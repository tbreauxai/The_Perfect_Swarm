import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProviderRegistry } from '../../src/swarm/providers/registry.ts';
import { globalProviderLimiter } from '../../src/swarm/providers/limiter.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from '../../src/swarm/loadBalancer.ts';
import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import {
  FULL_SLATE_PAGE_MAX_CALLS,
  MAX_REASONING_GAMES_HARD_CAP,
  MAX_REASONING_GAMES_PER_CALL,
  planFullSlatePages,
  resolveSeatChainFitBounds,
  seatContentFits,
  getSeatFitBounds,
} from '../../src/swarm/promptFitPolicy.ts';
import { COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION } from '../../src/swarm/engine/constants.ts';
import { partitionTaskAndContract } from '../../src/swarm/engine/analystExecution.ts';
import { renderCompactScorecardInstruction, scorecardV2 } from '../../src/swarm/engine/scorecard.ts';
import { adaptShadowSnapshot } from './adapter.ts';
import { buildProposerSeatPrompt } from './prompts.ts';
import { fitProposerSeatContent } from './seatContent.ts';
import { buildSnapshotBoardFreshness } from './lineFreshness.ts';
import { buildProposerShortlist } from './proposerShortlist.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import { DEFAULT_PROPOSER_SEAT_TIMEOUT_MS, DEFAULT_SEAT_TIMEOUT_MS, runShadowSwarm } from './run.ts';
import { buildLockedPick } from './daily.ts';

const SIGNALS = [
  { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-120b' },
  { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
  { id: 'manager', role: 'GodView Compiler', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
];

function buildBoardData(gameCount: number, padPerGame = 0, lastExtra = 0, contextPad = 0): string {
  const headers: string[] = [];
  const intel: string[] = [];
  const injuries: string[] = [];
  const dossiers: string[] = [];
  let nextRow = 1;
  for (let i = 0; i < gameCount; i += 1) {
    const eventId = `nba-${40190000 + i}`;
    const sport = 'basketball_nba';
    const opts: string[] = [];
    const rows: string[] = [];
    for (let k = 0; k < 6; k += 1) {
      const rowId = `R${nextRow++}`;
      opts.push(
        `${rowId} ${k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT'} Team ${i} ${k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : 'U 221.5 (-110)'}`,
      );
      rows.push(
        `${rowId}:${k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT'} Team ${i} ${k === 0 ? '-3.5' : k === 1 ? '+3.5' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5' : 'U 221.5'}`,
      );
    }
    const pad = ` roster form detail`.repeat(Math.ceil(padPerGame / 19)).slice(0, padPerGame)
      + (i === gameCount - 1 ? 'z'.repeat(lastExtra) : '');
    headers.push(
      `event_id=${eventId} | sport=${sport} | Away Team ${i} @ Home Team ${i} | commence=2026-12-19T19:${String(i % 60).padStart(2, '0')}:00.000Z | options: ${opts.join(', ')}`,
    );
    intel.push(
      `Matchup: Away Team ${i} @ Home Team ${i} [${sport}, ${eventId}, 2026-12-19T19:00:00.000Z]\n` +
      `Home (Home Team ${i}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1\n` +
      `Away (Away Team ${i}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4\n` +
      `H2H (2): 2025-01-08 HOME 75-68 AWAY | 2024-02-03 AWAY 70-66 HOME\n` +
      `Venue: Arena ${i}\n` +
      (contextPad > 0 ? `Context ${i}: ${'c'.repeat(contextPad)}\n` : '') +
      `Weather: indoor venue (weather not applicable)`,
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

function makeRequest(gameCount: number, options: { padPerGame?: number; lastExtra?: number; contextPad?: number } = {}) {
  return {
    task: `Analyze today's full ${gameCount}-game slate and build the best 3-leg parlay using only the slate rows.`,
    eventIds: [],
    data: buildBoardData(gameCount, options.padPerGame ?? 0, options.lastExtra ?? 0, options.contextPad ?? 0),
    scorecardMode: true,
    settings: { agents: SIGNALS, disableFallback: false },
  };
}

function liveTriggerPagingPlan(snapshot: ReturnType<typeof adaptShadowSnapshot>, role: string, providers: Array<{ provider: string; model?: string }>) {
  const headers = parseGameHeaders(snapshot.data, undefined).slice(0, 64);
  const entries = parseSnapshotUnifiedDossier(snapshot.data);
  const { userTask, contractBlock } = partitionTaskAndContract(snapshot.task, snapshot.userPrompt);
  const contractPrompt = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : '';
  const isQuant = /quant/i.test(role);
  const bounds = resolveSeatChainFitBounds(providers, 'analyst')!;
  const suffix = renderCompactScorecardInstruction('a1', scorecardV2());
  const composePrompt = (page: { headersText: string; dossierText: string; eventIds: string[]; index: number; total: number }) => {
    let text = `<user_task>\n${userTask || snapshot.task}\n</user_task>\nSystem rules win${contractPrompt}` +
      (isQuant
        ? `\n\nQuant lead form splits net margin health confirm steam\nNever pick 2 legs same event_id cap parlay ${headers.length}`
        : `\n\nMarket lead steam line movement confirm form health\nNever pick 2 legs same event_id cap parlay ${headers.length}`);
    text += `\n\nFull Slate Part ${page.index + 1}/${page.total}`;
    if (page.headersText) text += `\n\nGame Slate:\n${page.headersText}`;
    if (page.dossierText) text += `\n\nUnified Matchup Dossier:\n${page.dossierText}`;
    return text;
  };
  const plan = planFullSlatePages({
    headers,
    entries,
    systemInstruction: COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION,
    maxPromptChars: bounds.maxPromptChars,
    ...(typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0 ? { maxInputTokens: bounds.maxInputTokens } : {}),
    maxPages: Math.max(FULL_SLATE_PAGE_MAX_CALLS, Math.ceil(headers.length / Math.max(1, MAX_REASONING_GAMES_PER_CALL))),
    maxGamesPerPage: MAX_REASONING_GAMES_HARD_CAP,
    headerOptionsLimit: 0,
    toolSchemaChars: 2,
    dossierCharReserve: 35 + 16 + (isQuant ? 7 : 15),
    preserveFullFields: true,
    reservedSuffix: suffix,
    composePrompt,
  });
  return { plan, bounds };
}

beforeEach(() => {
  vi.stubEnv('GEMINI_API_KEY', 'test-gemini');
  vi.stubEnv('GROQ_API_KEY', 'test-groq');
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test-openrouter');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('MISTRAL_API_KEY', '');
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

describe('local shadow pick uses the live trigger paging path', () => {
  it('fits a 24-game board to the primary profile on local and live trigger paths', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(24, { padPerGame: 80, contextPad: 3000 }));
    const role = 'Quant Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a1', role);
    const providers = [
      { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
      { provider: 'openrouter', model: 'openrouter/free' },
    ];
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a1',
      role,
      lessonsBlock: '',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      providers,
      raw,
    });
    const live = liveTriggerPagingPlan(snapshot, role, providers);
    expect(live.plan).not.toBeNull();
    expect(live.plan!.pages.length).toBeGreaterThanOrEqual(1);
    expect(fit.fits).toBe(true);
    expect(fit.fit.strategy).toBe('paged');
    expect(fit.bounds.maxPromptChars).toBe(live.bounds.maxPromptChars);
    expect(fit.bounds.maxPromptChars).toBe(32000);
    const expectedEventIds = parseGameHeaders(snapshot.data, undefined).map((header) => header.eventId);
    expect(fit.pages.flatMap((page) => page.eventIds)).toEqual(expectedEventIds);
    expect(live.plan!.pages.flatMap((page) => page.eventIds)).toEqual(expectedEventIds);
    for (const page of fit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, fit.bounds)).toBe(true);
      expect(page.systemInstruction.length + page.prompt.length).toBeLessThanOrEqual(fit.bounds.maxPromptChars);
    }
  });

  it('locks real picks from a 24-game board and never reads the trigger parlay', async () => {
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const calls: Array<{ provider: string; role: string; chars: number; pages: number }> = [];
    const picks = ['R1', 'R7', 'R13'];
    const cardFor = (seat: string, promptText: string) => {
      const pageMatch = /Full Slate Part\s+(\d+)\s*\/\s*(\d+)/i.exec(promptText);
      const isFirst = !pageMatch || Number(pageMatch[1]) === 1;
      return JSON.stringify({
        seat,
        picks: isFirst ? picks.map((row) => ({ row, note: 'clean edge' })) : [],
        ...(isFirst ? { parlay: { rows: picks, targetFit: 'in' } } : {}),
        status: isFirst ? 'ok' : 'no_play',
        key_risk: 'line move',
        confidence: 0.6,
      });
    };
    for (const provider of ['gemini', 'groq', 'openrouter'] as const) {
      ProviderRegistry.register({
        providerName: provider,
        async call(options: any) {
          const role = String(options.role || '');
          const prompt = String(options.prompt || '');
          const pages = Number((/Full Slate Part\s+\d+\s*\/\s*(\d+)/i.exec(prompt) || [])[1] || 1);
          calls.push({ provider, role, chars: String(options.systemInstruction || '').length + prompt.length, pages });
          if (/quant/i.test(role)) return cardFor('a1', prompt);
          if (/market/i.test(role)) return cardFor('a2', prompt);
          if (/critic|risk/i.test(role)) {
            const rows = Array.from(prompt.matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim)).map((m) => String(m[1] || '').toUpperCase());
            return JSON.stringify({ seat: 'critic', verdicts: rows.map((row) => ({ row, verdict: 'approve', note: 'clean leg' })) });
          }
          return JSON.stringify({
            ui_title: 'Shadow final',
            summary: 'Best three legs: R1, R7, R13.',
            picks: picks.map((row) => ({ row, reason: 'clean edge' })),
            wageringPass: false,
            winProbability: 0.71,
            criticApproved: true,
            scorecards: [],
            components: [],
          });
        },
      } as any);
    }
    const snapshot = adaptShadowSnapshot(makeRequest(24, { padPerGame: 80, contextPad: 3000 }));
    const runNow = new Date('2026-12-19T17:00:00.000Z');
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'shadow-pick-paging-24',
      now: runNow,
      slateDate: '2026-12-19',
    });
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    for (const seatId of ['a1', 'a2'] as const) {
      const seat = report.seats.find((s) => s.seat === seatId)!;
      expect(seat.status).toBe('ok');
      expect(seat.fit!.strategy).toBe('paged');
      expect(seat.fit!.pages).toBeGreaterThan(1);
    }
    const marketCalls = calls.filter((call) => /market/i.test(call.role));
    expect(marketCalls.length).toBeGreaterThan(1);
    expect(marketCalls.every((call) => call.chars <= 8000)).toBe(true);
    expect((report.finalManagerResult as any).picks.map((p: any) => p.row)).toEqual(picks);

    // Create a decoy trigger parlay in a temp runs dir. The lock must ignore it.
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-pick-lock-'));
    try {
      const dateDir = path.join(tmpRoot, '2026-12-19');
      fs.mkdirSync(dateDir, { recursive: true });
      const triggerPath = path.join(dateDir, 'trigger-parlay.json');
      fs.writeFileSync(triggerPath, JSON.stringify({ legs: [{ rowId: 'R144' }, { rowId: 'R138' }, { rowId: 'R132' }] }));
      const readSpy = vi.spyOn(fs, 'readFileSync');
      const pick = buildLockedPick({
        report,
        snapshot,
        date: '2026-12-19',
        lessons: null,
        now: new Date('2026-12-19T17:00:00.000Z'),
      });
      expect(readSpy.mock.calls.some(([file]) => String(file).includes('trigger-parlay'))).toBe(false);
      expect(pick.status).toBe('locked');
      expect(pick.legs.map((leg) => leg.rowId)).toEqual(picks);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 15000);

  it('pages a 17-event, 24-row shortlist on a ~136k-char prompt into a few packed pages, not one event per page', () => {
    const DATE = '2026-12-28';
    const AS_OF = '2026-12-28T16:30:00.000Z';
    const COMMENCE = '2026-12-28T19:00:00.000Z';
    const GAME_COUNT = 17;
    const games: Array<{ id: string; away: string; home: string; rows: Array<{ rowId: string; label: string }> }> = [];
    let nextRow = 1;
    for (let i = 0; i < GAME_COUNT; i += 1) {
      const away = `Away University ${i}`;
      const home = `Home State University ${i}`;
      const rows: Array<{ rowId: string; label: string }> = [];
      // 8 rows per event, like the live 17-event / 138-row board.
      for (let k = 0; k < 8; k += 1) {
        const rowId = `R${nextRow++}`;
        const label = k < 2 ? `SPR ${k === 0 ? 'Home' : 'Away'} Team ${i} ${k === 0 ? '-3.5' : '+3.5'}(-110)`
          : k < 4 ? `ML ${k === 2 ? 'Home' : 'Away'} Team ${i}(${k === 2 ? '-165' : '+140'})`
          : k < 6 ? `TOT ${k === 4 ? 'Over' : 'Under'} 221.5(-110)`
          : `SPR ${k === 6 ? 'Home' : 'Away'} Team ${i} ${k === 6 ? '-2.5' : '+2.5'}(-110)`;
        rows.push({ rowId, label });
      }
      games.push({ id: `nba-${40190000 + i}`, away, home, rows });
    }
    // 24 shortlist rows across 17 events: both spreads on the first 7 games, home spread on the rest.
    const rowMath: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < games.length; i += 1) {
      const picks = i < 7 ? [games[i]!.rows[0]!, games[i]!.rows[1]!] : [games[i]!.rows[0]!];
      for (const row of picks) {
        rowMath[row.rowId] = {
          market: 'SPR',
          side: row === games[i]!.rows[0] ? 'home' : 'away',
          p_final: 0.56,
          ev_percentage: 2.4,
          price_american: -110,
          model_spread_a: 0,
        };
      }
    }
    const headers = games.map((game) =>
      `event_id=${game.id} | sport=basketball_nba | ${game.away} @ ${game.home} | commence=${COMMENCE} | ` +
      `rows=${game.rows.map((row) => `${row.rowId}:${row.label}`).join(',')}`);
    const intel = games.map((game) =>
      `Matchup: ${game.away} @ ${game.home} [basketball_nba, ${game.id}, ${COMMENCE}]\n` +
      `Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1\n` +
      `Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4\n` +
      `H2H (2): 2025-01-08 HOME 75-68 AWAY | 2024-02-03 AWAY 70-66 HOME\n` +
      `Venue: Arena ${game.id}\nWeather: indoor venue (weather not applicable)`);
    const injuries = games.map((game) =>
      `[${game.id}] ${game.away} @ ${game.home}: Home: J. Smith (questionable, ankle) | Away: M. Jones (out, knee) | ` +
      `Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`);
    const dossiers = games.map((game) =>
      [
        `=== GAME DOSSIER: ${game.id} ===`,
        `Rows: ${game.rows.map((row) => `${row.rowId}:${row.label}`).join(' | ')}`,
        'Neutral site: false',
        'Site type: home',
        `Venue: Arena ${game.id}`,
        `Odds freshness: fresh`,
        `Fundamentals: Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1 | Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable | Form notes:${' roster form detail'.repeat(292)}`,
        `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
        `Market: ${game.rows.map((row) => row.label).join(' / ')} | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of ${AS_OF}`,
        'Weather: indoor venue (weather not applicable)',
        'Gaps: none',
      ].join('\n'));
    const data = [
      '=== COMPACT SLATE ===', ...headers, '',
      '=== MATCHUP & ENVIRONMENTAL INTEL ===', intel.join('\n\n'), '',
      '=== CRITICAL INJURIES & SCRATCHES ===', injuries.join('\n'), '',
      ...dossiers,
    ].join('\n');
    const snapshot = adaptShadowSnapshot({
      snapshot_id: 'snap-local-pick-paging-24-shortlist-rows',
      row_math: { rows: rowMath },
      request_body: {
        task: "Analyze today's full slate and build the best 3-leg parlay using only the slate rows.",
        eventIds: games.map((game) => game.id),
        data,
        scorecardMode: true,
        allowParlay: true,
        allowSameGame: false,
        domain: 'multi-sport',
        settings: { agents: SIGNALS, disableFallback: false },
      },
    });
    const board = buildSnapshotBoardFreshness(snapshot, {
      now: new Date('2026-12-28T17:00:00.000Z'),
      slateDate: DATE,
    });
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.bypassed).toBe(false);
    expect(shortlist.offeredRowIds).toHaveLength(24);
    const providers = [
      { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
    ];
    for (const seat of ['a1', 'a2'] as const) {
      const role = seat === 'a1' ? 'Quant Proposer' : 'Market Proposer';
      const raw = buildProposerSeatPrompt(snapshot, seat, role, undefined, '', board);
      expect(raw.prompt.length + raw.systemInstruction.length).toBeGreaterThanOrEqual(130000);
      expect(raw.prompt.length + raw.systemInstruction.length).toBeLessThanOrEqual(145000);
      const fit = fitProposerSeatContent({
        snapshot,
        seat,
        role,
        lessonsBlock: '',
        provider: seat === 'a1' ? 'gemini' : 'groq',
        model: seat === 'a1' ? 'gemini-3.5-flash-lite' : 'openai/gpt-oss-120b',
        providers,
        raw,
        boardFreshness: board,
      });
      expect(fit.fits).toBe(true);
      expect(fit.fit.strategy).toBe('paged');
      const primary = getSeatFitBounds(seat === 'a1' ? 'gemini' : 'groq', seat === 'a1' ? 'gemini-3.5-flash-lite' : 'openai/gpt-oss-120b', 'analyst');
      expect(fit.bounds.maxPromptChars).toBe(primary.maxPromptChars);
      // Packed pages under the seat's own primary profile, never one event per page.
      expect(fit.fit.pages).toBeGreaterThanOrEqual(seat === 'a1' ? 2 : 4);
      expect(fit.fit.pages).toBeLessThanOrEqual(seat === 'a1' ? 6 : 6);
      expect(fit.unfitReason ?? '').not.toMatch(/paging_failed_for_24_games|paging_failed_for_17_games|refusing_single_trimmed_page/);
      // Every event stays whole, appears once, and stays in order.
      expect(fit.pages.flatMap((page) => page.eventIds)).toEqual(games.map((game) => game.id));
      expect(new Set(fit.pages.flatMap((page) => page.eventIds)).size).toBe(GAME_COUNT);
      for (const page of fit.pages) {
        expect(seatContentFits(page.systemInstruction, page.prompt, fit.bounds)).toBe(true);
        expect(page.systemInstruction.length + page.prompt.length).toBeLessThanOrEqual(primary.maxPromptChars);
        // Every offered row appears on every page.
        for (const rowId of shortlist.offeredRowIds) {
          expect(page.prompt).toContain(`${rowId} | event_id=`);
        }
        // No event is split across pages: a page carries all rows of each event it lists.
        for (const eventId of page.eventIds) {
          const game = games.find((item) => item.id === eventId)!;
          expect(page.prompt.match(new RegExp(`event_id=${eventId}\\b`, 'g'))?.length).toBeGreaterThan(0);
          for (const row of game.rows) {
            expect(page.prompt).toMatch(new RegExp(`\\b${row.rowId}\\b`));
          }
        }
      }
    }
  });

  it('uses a 900 s proposer seat budget and ends with a named timeout reason when it is exceeded', async () => {
    expect(DEFAULT_PROPOSER_SEAT_TIMEOUT_MS).toBe(900_000);
    expect(DEFAULT_SEAT_TIMEOUT_MS).toBe(360_000);
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const picks = ['R1', 'R7', 'R13'];
    const cardFor = (seat: string, promptText: string) => {
      const pageMatch = /Full Slate Part\s+(\d+)\s*\/\s*(\d+)/i.exec(promptText);
      const isFirst = !pageMatch || Number(pageMatch[1]) === 1;
      return JSON.stringify({
        seat,
        picks: isFirst ? picks.map((row) => ({ row, note: 'clean edge' })) : [],
        ...(isFirst ? { parlay: { rows: picks, targetFit: 'in' } } : {}),
        status: isFirst ? 'ok' : 'no_play',
        key_risk: 'line move',
        confidence: 0.6,
      });
    };
    let onSecondPage = 0;
    let releaseSecondPage!: () => void;
    const bothOnSecondPage = new Promise<void>((resolve) => {
      releaseSecondPage = resolve;
    });
    const hangOnSecondPage = (options: any) => new Promise<never>((_, reject) => {
      onSecondPage += 1;
      if (onSecondPage >= 2) releaseSecondPage();
      options.signal?.addEventListener('abort', () => reject(new Error('seat budget aborted')), { once: true });
    });
    for (const provider of ['gemini', 'groq', 'openrouter'] as const) {
      ProviderRegistry.register({
        providerName: provider,
        async call(options: any) {
          const role = String(options.role || '');
          const prompt = String(options.prompt || '');
          const page = Number((/Full Slate Part\s+(\d+)\s*\/\s*(\d+)/i.exec(prompt) || [])[1] || 1);
          if (/quant/i.test(role)) return page === 1 ? cardFor('a1', prompt) : hangOnSecondPage(options);
          if (/market/i.test(role)) return page === 1 ? cardFor('a2', prompt) : hangOnSecondPage(options);
          if (/critic|risk/i.test(role)) {
            const rows = Array.from(prompt.matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim)).map((m) => String(m[1] || '').toUpperCase());
            return JSON.stringify({ seat: 'critic', verdicts: rows.map((row) => ({ row, verdict: 'approve', note: 'clean leg' })) });
          }
          return JSON.stringify({
            ui_title: 'Shadow final',
            summary: 'Best three legs: R1, R7, R13.',
            picks: picks.map((row) => ({ row, reason: 'clean edge' })),
            wageringPass: false,
            winProbability: 0.71,
            criticApproved: true,
            scorecards: [],
            components: [],
          });
        },
      } as any);
    }
    // Capture the proposer seat-budget timers (900000 ms) and fire them after page 2 starts.
    const realSetTimeout = globalThis.setTimeout;
    const seatBudgetTimers: Array<{ delay: number; fire: () => void }> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, delay?: any, ...args: any[]) => {
      if (Number(delay) === 900_000) {
        seatBudgetTimers.push({ delay: Number(delay), fire: () => fn(...args) });
        return { unref() {} } as any;
      }
      return realSetTimeout(fn, delay, ...args);
    }) as any);
    const snapshot = adaptShadowSnapshot(makeRequest(24, { padPerGame: 80, contextPad: 3000 }));
    const reportPromise = runShadowSwarm(snapshot, {
      runId: 'shadow-pick-proposer-seat-budget',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
    });
    await bothOnSecondPage;
    expect(seatBudgetTimers.map((timer) => timer.delay)).toEqual([900_000, 900_000]);
    for (const timer of seatBudgetTimers) timer.fire();
    const report = await reportPromise;
    for (const seatId of ['a1', 'a2'] as const) {
      const seat = report.seats.find((s) => s.seat === seatId)!;
      expect(seat.status).toBe('error');
      expect(seat.error).toMatch(new RegExp(`seat_timeout \\(${seatId}\\)`));
      expect(seat.error).toContain('seat budget: 900000ms');
      expect(report.errors.some((entry) => entry.seat === seatId && /seat_timeout/.test(entry.message))).toBe(true);
    }
  }, 15000);

  it('reports a real unfit error instead of sending a silent trimmed single page', () => {
    const request = makeRequest(24, { padPerGame: 80, contextPad: 3000 });
    request.data = request.data.replace(
      'event_id=nba-40190023 | sport=basketball_nba | Away Team 23 @ Home Team 23 |',
      `event_id=nba-40190023 | sport=basketball_nba | ${'A'.repeat(5000)} @ ${'H'.repeat(5000)} |`,
    );
    const snapshot = adaptShadowSnapshot(request);
    const role = 'Quant Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a1', role);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a1',
      role,
      lessonsBlock: '',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      providers: [
        { provider: 'groq', model: 'openai/gpt-oss-120b' },
        { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      ],
      raw,
    });
    expect(fit.fits).toBe(false);
    expect(fit.fit.strategy).toBe('unfit');
    expect(fit.fit.sentChars).toBe(0);
    expect(fit.unfitReason).toMatch(/paging_failed_for_24_games|refusing_single_trimmed_page|content_unfit_for_model/);
    expect(fit).not.toMatchObject({ fits: true, fit: { strategy: 'trimmed', pages: 1 } });
  });
});
