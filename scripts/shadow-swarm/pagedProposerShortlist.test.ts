import { describe, expect, it } from 'vitest';
import { adaptShadowSnapshot } from './adapter.ts';
import { buildSnapshotBoardFreshness } from './lineFreshness.ts';
import { buildProposerSeatPrompt } from './prompts.ts';
import { fitProposerSeatContent } from './seatContent.ts';
import { runShadowSwarm } from './run.ts';
import { buildLockedPick } from './daily.ts';
import { seatContentFits } from '../../src/swarm/promptFitPolicy.ts';

const DATE = '2026-12-27';
const NOW = new Date('2026-12-27T15:00:00.000Z');
const AS_OF = '2026-12-27T14:30:00.000Z';
const COMMENCE = '2026-12-27T19:00:00.000Z';
const GAME_COUNT = 8;

interface RowSpec {
  rowId: string;
  label: string;
}

interface GameSpec {
  id: string;
  away: string;
  home: string;
  rows: RowSpec[];
}

function makeGames(gameCount = GAME_COUNT): GameSpec[] {
  const games: GameSpec[] = [];
  let nextRow = 1;
  for (let i = 0; i < gameCount; i += 1) {
    const rows: RowSpec[] = [
      { rowId: `R${nextRow++}`, label: `SPR Home Team ${i} -2.5(-110)` },
      { rowId: `R${nextRow++}`, label: `ML Home Team ${i}(-140)` },
      { rowId: `R${nextRow++}`, label: `SPR Away Team ${i} +2.5(-110)` },
      { rowId: `R${nextRow++}`, label: `TOT Over 44.5(-110)` },
    ];
    games.push({
      id: `nba-${40190000 + i}`,
      away: `Away Team ${i}`,
      home: `Home Team ${i}`,
      rows,
    });
  }
  return games;
}

function rowMathFor(games: GameSpec[]) {
  const rows: Record<string, Record<string, unknown>> = {};
  for (const game of games) {
    const [homeSpread, , awaySpread, total] = game.rows;
    if (homeSpread) {
      rows[homeSpread.rowId] = {
        market: 'SPR',
        side: 'home',
        p_final: 0.56,
        ev_percentage: 2.4,
        price_american: -110,
        model_spread_a: 0,
      };
    }
    if (awaySpread) {
      rows[awaySpread.rowId] = {
        market: 'SPR',
        side: 'away',
        p_final: 0.56,
        ev_percentage: 2.4,
        price_american: -110,
        model_spread_a: 0,
      };
    }
    if (total) {
      // Gate failure: edge withheld because the model disagrees with the market.
      rows[total.rowId] = {
        market: 'TOT',
        side: 'over',
        p_final: 0.55,
        ev_percentage: 2.0,
        price_american: -110,
        model_spread_a: 0,
        edge_withheld: 'model_disagrees_market',
      };
    }
    // The moneyline row is omitted from row_math, so it fails as row_math_missing.
  }
  return rows;
}

function makeData(games: GameSpec[]): string {
  const headers = games.map(
    (game) =>
      `event_id=${game.id} | sport=basketball_nba | ${game.away} @ ${game.home} | commence=${COMMENCE} | ` +
      `rows=${game.rows.map((row) => `${row.rowId}:${row.label}`).join(',')}`,
  );
  const intel = games.map(
    (game) =>
      `Matchup: ${game.away} @ ${game.home} [basketball_nba, ${game.id}, ${COMMENCE}]\n` +
      `Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1\n` +
      `Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4\n` +
      `H2H (2): 2025-01-08 HOME 75-68 AWAY | 2024-02-03 AWAY 70-66 HOME\n` +
      `Venue: Arena ${game.id}\nWeather: indoor venue (weather not applicable)`,
  );
  const injuries = games.map(
    (game) =>
      `[${game.id}] ${game.away} @ ${game.home}: Home: J. Smith (questionable, ankle) | Away: M. Jones (out, knee) | ` +
      `Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
  );
  const dossiers = games.map((game) =>
    [
      `=== GAME DOSSIER: ${game.id} ===`,
      `Rows: ${game.rows.map((row) => `${row.rowId}:${row.label}`).join(' | ')}`,
      'Neutral site: false',
      'Site type: home',
      `Venue: Arena ${game.id}`,
      `Fundamentals: Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1 | Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable | Form notes:${' roster form detail'.repeat(30)}`,
      `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
      `Market: ${game.rows.map((row) => row.label).join(' / ')} | Line history: 1 snapshot | Steam: neutral (0 pts) | Divergence: none | as of ${AS_OF}`,
      'Weather: indoor venue (weather not applicable)',
      'Gaps: none',
    ].join('\n'),
  );
  return [
    '=== COMPACT SLATE ===',
    ...headers,
    '',
    '=== MATCHUP & ENVIRONMENTAL INTEL ===',
    intel.join('\n\n'),
    '',
    '=== CRITICAL INJURIES & SCRATCHES ===',
    injuries.join('\n'),
    '',
    ...dossiers,
  ].join('\n');
}

function makeSnapshot(options: {
  games?: GameSpec[];
  rowMath: Record<string, Record<string, unknown>>;
}) {
  const games = options.games || makeGames();
  return adaptShadowSnapshot({
    snapshot_id: 'snap-paged-proposer-shortlist',
    row_math: { rows: options.rowMath },
    request_body: {
      task: "Analyze today's full slate and build the best 3-leg parlay using only the slate rows.",
      eventIds: games.map((game) => game.id),
      data: makeData(games),
      scorecardMode: true,
      allowParlay: true,
      allowSameGame: false,
      domain: 'multi-sport',
      settings: { disableFallback: true, forceFullSwarm: true },
    },
  });
}

function sectionBetween(prompt: string, start: string, end: string): string {
  const startIndex = prompt.indexOf(start);
  if (startIndex < 0) return '';
  const from = startIndex + start.length;
  const endIndex = prompt.indexOf(end, from);
  return endIndex < 0 ? prompt.slice(from) : prompt.slice(from, endIndex);
}

function offeredRowIdsFromPrompt(prompt: string): string[] {
  const section = sectionBetween(prompt, 'Pickable Slate', 'Pick ONLY row ids');
  return Array.from(section.matchAll(/^(R\d+) \| event_id=/gm), (match) => String(match[1]));
}

function gameSlateEventIds(prompt: string): string[] {
  const slate = sectionBetween(prompt, '\n\nGame Slate:\n', '\n\n');
  return Array.from(
    new Set(Array.from(slate.matchAll(/event_id=([a-z0-9-]+)/gi), (match) => String(match[1]))),
  );
}

describe('paged proposer path uses the gate-aware shortlist', () => {
  it('keeps the whole board in context and offers only gate-passing rows in R# order with no cap', () => {
    const games = makeGames();
    const snapshot = makeSnapshot({ games, rowMath: rowMathFor(games) });
    const board = buildSnapshotBoardFreshness(snapshot, { now: NOW, slateDate: DATE });
    const providers = [
      { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
    ];
    const expectedOffered = games
      .flatMap((game) => [game.rows[0]!.rowId, game.rows[2]!.rowId])
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    const failingRows = games
      .flatMap((game) => [game.rows[1]!.rowId, game.rows[3]!.rowId])
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

    const fitFor = (seat: 'a1' | 'a2', role: string) => {
      const raw = buildProposerSeatPrompt(snapshot, seat, role, undefined, '', board);
      return fitProposerSeatContent({
        snapshot,
        seat,
        role,
        lessonsBlock: '',
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        providers,
        raw,
        boardFreshness: board,
      });
    };
    const a1 = fitFor('a1', 'Quant Proposer');
    const a2 = fitFor('a2', 'Market Proposer');

    expect(a1.fits).toBe(true);
    expect(a1.fit.strategy).toBe('paged');
    expect(a1.pages.length).toBeGreaterThanOrEqual(1);
    expect(a2.fits).toBe(true);
    expect(a2.fit.strategy).toBe('paged');
    expect(a2.pages.length).toBeGreaterThanOrEqual(1);

    const allBoardEventIds = new Set(games.map((game) => game.id));
    const seenEventIds = new Set<string>();
    const seenRowsInDossier = new Set<string>();

    for (const page of a1.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, a1.bounds)).toBe(true);
      expect(page.prompt).toContain('Pickable Slate (ONLY these gate-passing rows are offered');
      expect(page.prompt).toContain(
        'rows outside the Pickable Slate are NOT offered and are NOT pickable.',
      );
      expect(offeredRowIdsFromPrompt(page.prompt)).toEqual(expectedOffered);
      for (const rowId of failingRows) {
        expect(offeredRowIdsFromPrompt(page.prompt)).not.toContain(rowId);
      }

      // Context still carries the full board: every game on this page keeps all
      // of its rows (including gate-failing rows) in the dossier Rows: lines.
      const pageEventIds = gameSlateEventIds(page.prompt);
      expect(pageEventIds.length).toBeGreaterThan(0);
      const dossier = sectionBetween(page.prompt, '\n\nUnified Matchup Dossier:\n', '\n\nSnapshot');
      for (const eventId of pageEventIds) {
        seenEventIds.add(eventId);
        const game = games.find((item) => item.id === eventId)!;
        for (const row of game.rows) {
          expect(dossier).toContain(row.rowId);
          seenRowsInDossier.add(row.rowId);
        }
      }
    }

    expect(seenEventIds).toEqual(allBoardEventIds);
    expect(seenRowsInDossier.size).toBe(games.length * 4);
    for (const rowId of failingRows) {
      expect(seenRowsInDossier.has(rowId)).toBe(true);
    }

    // Same offered list for a1 and a2 on every page.
    const a2Offered = a2.pages.map((page) => offeredRowIdsFromPrompt(page.prompt));
    expect(a2Offered.every((list) => list.length === expectedOffered.length)).toBe(true);
    expect(a2Offered).toEqual(a1.pages.map((page) => offeredRowIdsFromPrompt(page.prompt)));
  });

  it('forces paging on a snapshot with zero gate-eligible rows and keeps proposer pages with no pickable rows', () => {
    const games = makeGames();
    const failingMath = {
      R1: {
        market: 'SPR',
        side: 'home',
        p_final: 0.56,
        ev_percentage: 2.4,
        price_american: -110,
        model_spread_a: 0,
        edge_withheld: 'model_disagrees_market',
      },
    };
    const snapshot = makeSnapshot({ games, rowMath: failingMath });
    const board = buildSnapshotBoardFreshness(snapshot, { now: NOW, slateDate: DATE });
    const lessonsBlock = [
      'Jarvis Shadow Lessons (zero-eligible paging test)',
      'Rules:',
      ...Array.from({ length: 200 }, (_, index) => `- [RULE-ZERO-${index}] ${'x'.repeat(200)}`),
    ].join('\n');
    const raw = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, lessonsBlock, board);
    expect(raw.prompt.length).toBeGreaterThan(32000);

    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a1',
      role: 'Quant Proposer',
      lessonsBlock,
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      raw,
      boardFreshness: board,
    });
    expect(fit.fits).toBe(true);
    expect(fit.fit.strategy).toBe('paged');
    expect(fit.pages.length).toBeGreaterThan(1);

    const boardPages = fit.pages.filter((page) => page.prompt.includes('\n\nGame Slate:\n'));
    expect(boardPages.length).toBeGreaterThan(0);
    for (const page of fit.pages) {
      expect(offeredRowIdsFromPrompt(page.prompt)).toEqual([]);
    }
    for (const page of boardPages) {
      expect(page.prompt).toContain('Pickable Slate (no gate-eligible rows: no_gate_eligible_rows)');
      expect(page.prompt).not.toContain('Pickable Slate (ONLY these gate-passing rows are offered');
    }

    // The raw prompt and the paged pages use the same zero-eligible words.
    expect(raw.prompt).toContain('(no gate-eligible rows: no_gate_eligible_rows)');
    const joined = fit.pages.map((page) => page.prompt).join('\n');
    for (const game of games) {
      expect(joined).toContain(`=== GAME DOSSIER: ${game.id} ===`);
    }
  });

  it('short-circuits a paged board with zero gate-eligible rows to no_play no_gate_eligible_rows before any seat call', async () => {
    const games = makeGames();
    const failingMath = {
      R1: {
        market: 'SPR',
        side: 'home',
        p_final: 0.56,
        ev_percentage: 2.4,
        price_american: -110,
        model_spread_a: 0,
        edge_withheld: 'model_disagrees_market',
      },
    };
    const snapshot = makeSnapshot({ games, rowMath: failingMath });
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'shadow-paged-no-gate-eligible-rows',
      now: NOW,
      slateDate: DATE,
    });

    expect(report.finalStatus).toBe('no_play');
    expect(report.errors).toEqual([]);
    expect(report.finalManagerResult).toMatchObject({
      status: 'no_play',
      reason: 'no_gate_eligible_rows',
    });
    for (const seat of report.seats) {
      expect(seat.status).toBe('skipped');
      expect(seat.attempts).toEqual([]);
      expect(seat.error).toBe('no_gate_eligible_rows');
    }
    const pick = buildLockedPick({ report, snapshot, date: DATE, now: NOW });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toMatch(/^no_gate_eligible_rows\b/);
  });
});
