import { describe, expect, it } from 'vitest';
import { adaptShadowSnapshot } from './adapter.ts';
import { buildSnapshotBoardFreshness } from './lineFreshness.ts';
import {
  buildProposerShortlist,
  classifyProposerRow,
  filterContextTextToShortlist,
  PROPOSER_SHORTLIST_MAX_ROWS,
} from './proposerShortlist.ts';
import { buildProposerSeatPrompt, buildSlateSection, buildCriticSeatPrompt, buildManagerSeatPrompt } from './prompts.ts';
import { buildLockedPick } from './daily.ts';
import { buildBlackboard } from '../../src/swarm/engine/blackboard.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';

const DATE = '2026-12-27';
const NOW = new Date('2026-12-27T15:00:00.000Z');
const AS_OF = '2026-12-27T14:30:00.000Z';
const STALE_AS_OF = '2026-12-27T06:00:00.000Z';
const COMMENCE = '2026-12-27T19:00:00.000Z';

interface RowSpec {
  rowId: string;
  label: string;
}

interface GameSpec {
  id: string;
  away: string;
  home: string;
  rows: RowSpec[];
  asOf?: string;
}

interface RowMathSpec {
  market?: string;
  side?: string;
  p_final?: number | null;
  ev_percentage?: number | null;
  price_american?: number | null;
  edge_withheld?: string;
  model_spread_a?: number | null;
}

function defaultGames(): GameSpec[] {
  return [
    {
      id: 'nba-1',
      away: 'Away One',
      home: 'Home One',
      rows: [
        { rowId: 'R1', label: 'SPR Home One -2.5(-110)' },
        { rowId: 'R2', label: 'ML Home One(-140)' },
      ],
    },
    {
      id: 'nfl-1',
      away: 'Away Two',
      home: 'Home Two',
      rows: [
        { rowId: 'R3', label: 'SPR Home Two -1.5(-110)' },
        { rowId: 'R4', label: 'TOT Over 44.5(-110)' },
      ],
    },
    {
      id: 'nhl-1',
      away: 'Away Three',
      home: 'Home Three',
      rows: [
        { rowId: 'R5', label: 'SPR Home Three -1.5(-110)' },
        { rowId: 'R6', label: 'ML Home Three(-130)' },
      ],
    },
  ];
}

function defaultRowMath(): Record<string, RowMathSpec> {
  return {
    R1: { market: 'SPR', side: 'home', p_final: 0.56, ev_percentage: 2.4, price_american: -110, model_spread_a: 0 },
    R2: { market: 'ML', side: 'home', p_final: 0.6, ev_percentage: 4.2, price_american: -140 },
    R3: { market: 'SPR', side: 'home', p_final: 0.57, ev_percentage: 2.2, price_american: -110, model_spread_a: 0 },
    R4: { market: 'TOT', side: 'over', p_final: 0.55, ev_percentage: 2.0, price_american: -110, model_spread_a: 0 },
    R5: { market: 'SPR', side: 'home', p_final: 0.58, ev_percentage: 2.6, price_american: -110, model_spread_a: 0 },
    R6: { market: 'ML', side: 'home', p_final: 0.57, ev_percentage: 4.0, price_american: -130 },
  };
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
  const dossiers = games.map((game) => {
    const asOf = game.asOf || AS_OF;
    return [
      `=== GAME DOSSIER: ${game.id} ===`,
      `Rows: ${game.rows.map((row) => `${row.rowId}:${row.label}`).join(' | ')}`,
      'Neutral site: false',
      'Site type: home',
      `Venue: Arena ${game.id}`,
      `Fundamentals: Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1 | Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable`,
      `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
      `Market: ${game.rows.map((row) => row.label).join(' / ')} | Line history: 1 snapshot | Steam: neutral (0 pts) | Divergence: none | as of ${asOf}`,
      'Weather: indoor venue (weather not applicable)',
      'Gaps:',
    ].join('\n');
  });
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
  rowMath?: Record<string, RowMathSpec>;
  omitRowMath?: boolean;
} = {}) {
  const games = options.games || defaultGames();
  const rowMath = options.rowMath || defaultRowMath();
  return adaptShadowSnapshot({
    snapshot_id: 'snap-proposer-shortlist',
    ...(options.omitRowMath ? {} : { row_math: { rows: rowMath } }),
    request_body: {
      task: "Analyze today's 3-game slate and build the best 3-leg parlay using only the slate rows.",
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

function boardFor(snapshot: ReturnType<typeof makeSnapshot>) {
  return buildSnapshotBoardFreshness(snapshot, { now: NOW, slateDate: DATE });
}

describe('gate-aware proposer shortlist', () => {
  it('offers an eligible fresh spread row that passes engine veto', () => {
    const snapshot = makeSnapshot();
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    expect(shortlist.offeredEventIds).toEqual(['nba-1', 'nfl-1', 'nhl-1']);
    expect(shortlist.dropped).toEqual([]);
    expect(shortlist.bypassed).toBe(false);
    expect(shortlist.bypassReason).toBeNull();
    expect(shortlist.capApplied).toBe(false);
    expect(shortlist.headers.flatMap((header) => header.options.map((option) => option.id))).toEqual([
      'R1',
      'R2',
      'R3',
      'R4',
      'R5',
      'R6',
    ]);
    expect(shortlist.entries).toHaveLength(3);
  });

  it('requires the row math market to be approved (h2h, spread or total)', () => {
    const snapshot = makeSnapshot();
    const board = boardFor(snapshot);
    const fresh = board.rows.get('R1')!;
    const pass = classifyProposerRow({
      rowId: 'R1',
      optionText: 'H2H Home One(-140)',
      rowMath: { market: 'h2h', ev_percentage: 4.2, price_american: -140 },
      engineVeto: { failure: null, skippedChecks: [] },
      freshness: fresh,
    });
    expect(pass).toEqual({ eligible: true });
    const prop = classifyProposerRow({
      rowId: 'R1',
      optionText: 'SPR Home One -2.5(-110)',
      rowMath: { market: 'prop', ev_percentage: 2.4, price_american: -110 },
      engineVeto: { failure: null, skippedChecks: [] },
      freshness: fresh,
    });
    expect(prop).toEqual({ eligible: false, reason: 'market_not_approved' });
  });

  it('drops a row whose label market does not match row_math.market', () => {
    const snapshot = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R1: { market: 'total', side: 'over', p_final: 0.56, ev_percentage: 2.4, price_american: -110 },
      },
    });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).not.toContain('R1');
    expect(shortlist.dropped).toContainEqual({ rowId: 'R1', reason: 'market_mismatch', detail: 'row_math.market=total' });
  });

  it('drops a row when edge_withheld is model_disagrees_market', () => {
    const snapshot = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R2: { ...defaultRowMath().R2, edge_withheld: 'model_disagrees_market' },
      },
    });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).not.toContain('R2');
    expect(shortlist.dropped).toContainEqual({
      rowId: 'R2',
      reason: 'edge_withheld',
      detail: 'model_disagrees_market',
    });
    const other = classifyProposerRow({
      rowId: 'R2',
      optionText: 'ML Home One(-140)',
      rowMath: { market: 'ML', ev_percentage: 4.2, price_american: -140, edge_withheld: 'none' },
      engineVeto: { failure: null, skippedChecks: [] },
      freshness: board.rows.get('R2')!,
    });
    expect(other).toEqual({ eligible: true });
  });

  it('reads ev_percentage as percentage points and requires a finite number', () => {
    const snapshot = makeSnapshot();
    const board = boardFor(snapshot);
    const fresh = board.rows.get('R2')!;
    // ML favorite -140 base hurdle is 2.5%; 2.4 points fails the engine gate.
    const below = classifyProposerRow({
      rowId: 'R2',
      optionText: 'ML Home One(-140)',
      rowMath: { market: 'ML', p_final: 0.6, ev_percentage: 2.4, price_american: -140 },
      engineVeto: { failure: 'edge_below_min: R2', skippedChecks: [] },
      freshness: fresh,
    });
    expect(below).toEqual({ eligible: false, reason: 'engine_veto' });
    const pass = classifyProposerRow({
      rowId: 'R2',
      optionText: 'ML Home One(-140)',
      rowMath: { market: 'ML', p_final: 0.6, ev_percentage: 2.6, price_american: -140 },
      engineVeto: { failure: null, skippedChecks: [] },
      freshness: fresh,
    });
    expect(pass).toEqual({ eligible: true });
    const missing = classifyProposerRow({
      rowId: 'R2',
      optionText: 'ML Home One(-140)',
      rowMath: { market: 'ML', p_final: 0.6, ev_percentage: Number.NaN, price_american: -140 },
      engineVeto: { failure: null, skippedChecks: ['edge'] },
      freshness: fresh,
    });
    expect(missing).toEqual({ eligible: false, reason: 'ev_missing' });
  });

  it('requires finite nonzero price_american and odds in the row label', () => {
    const snapshot = makeSnapshot();
    const board = boardFor(snapshot);
    const fresh = board.rows.get('R1')!;
    const zeroPrice = classifyProposerRow({
      rowId: 'R1',
      optionText: 'SPR Home One -2.5(-110)',
      rowMath: { market: 'SPR', ev_percentage: 2.4, price_american: 0 },
      engineVeto: { failure: null, skippedChecks: [] },
      freshness: fresh,
    });
    expect(zeroPrice).toEqual({ eligible: false, reason: 'price_missing' });
    const missingOdds = classifyProposerRow({
      rowId: 'R1',
      optionText: 'SPR Home One -2.5',
      rowMath: { market: 'SPR', ev_percentage: 2.4, price_american: -110 },
      engineVeto: { failure: null, skippedChecks: [] },
      freshness: fresh,
    });
    expect(missingOdds).toEqual({ eligible: false, reason: 'label_odds_missing' });
  });

  it('drops a row when engineVeto has a failure', () => {
    const snapshot = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R1: { ...defaultRowMath().R1, ev_percentage: 0.5 },
        R2: { ...defaultRowMath().R2, p_final: 0.45 },
      },
    });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).not.toContain('R1');
    expect(shortlist.offeredRowIds).not.toContain('R2');
    expect(shortlist.dropped.find((row) => row.rowId === 'R1')).toMatchObject({
      reason: 'engine_veto',
      detail: expect.stringContaining('edge_below_min: R1'),
    });
    expect(shortlist.dropped.find((row) => row.rowId === 'R2')).toMatchObject({
      reason: 'engine_veto',
      detail: expect.stringContaining('p_final_below_min: R2'),
    });
  });

  it('allows only skippedChecks pFinal and rejects a skipped edge check', () => {
    const pFinalMissing = makeSnapshot({
      rowMath: { ...defaultRowMath(), R2: { ...defaultRowMath().R2, p_final: null } },
    });
    const pFinalBoard = boardFor(pFinalMissing);
    const pFinalShortlist = buildProposerShortlist({ snapshot: pFinalMissing, boardFreshness: pFinalBoard });
    expect(pFinalShortlist.offeredRowIds).toContain('R2');
    expect(pFinalShortlist.dropped.some((row) => row.rowId === 'R2')).toBe(false);

    const edgeMissing = makeSnapshot({
      rowMath: { ...defaultRowMath(), R2: { ...defaultRowMath().R2, ev_percentage: null } },
    });
    const edgeBoard = boardFor(edgeMissing);
    const edgeShortlist = buildProposerShortlist({ snapshot: edgeMissing, boardFreshness: edgeBoard });
    expect(edgeShortlist.offeredRowIds).not.toContain('R2');
    expect(edgeShortlist.dropped).toContainEqual({
      rowId: 'R2',
      reason: 'ev_missing',
    });
    const skippedEdge = classifyProposerRow({
      rowId: 'R2',
      optionText: 'ML Home One(-140)',
      rowMath: { market: 'ML', p_final: 0.6, ev_percentage: 4.2, price_american: -140 },
      engineVeto: { failure: null, skippedChecks: ['edge'] },
      freshness: edgeBoard.rows.get('R2')!,
    });
    expect(skippedEdge).toEqual({ eligible: false, reason: 'skipped_check_not_pFinal' });
    const combo = classifyProposerRow({
      rowId: 'R2',
      optionText: 'ML Home One(-140)',
      rowMath: { market: 'ML', p_final: 0.6, ev_percentage: 4.2, price_american: -140 },
      engineVeto: { failure: null, skippedChecks: ['pFinal', 'edge'] },
      freshness: edgeBoard.rows.get('R2')!,
    });
    expect(combo).toEqual({ eligible: false, reason: 'skipped_check_not_pFinal' });
  });

  it('drops a stale row and keeps a fresh row on the same slate', () => {
    const games = defaultGames();
    games[0]!.asOf = STALE_AS_OF;
    const snapshot = makeSnapshot({ games });
    const board = boardFor(snapshot);
    expect(board.staleRowIds).toEqual(expect.arrayContaining(['R1', 'R2']));
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).toEqual(['R3', 'R4', 'R5', 'R6']);
    expect(shortlist.offeredEventIds).toEqual(['nfl-1', 'nhl-1']);
    const stale = shortlist.dropped.find((row) => row.rowId === 'R1')!;
    expect(stale.reason).toBe('stale_line');
    expect(stale.detail).toContain('stale_age');
  });

  it('keeps the existing heavy-chalk gate and >5% waiver with no new cutoff', () => {
    const chalkNoWaiver = makeSnapshot({
      games: defaultGames(),
      rowMath: {
        ...defaultRowMath(),
        R2: { market: 'ML', side: 'home', p_final: 0.6, ev_percentage: 4.0, price_american: -230 },
      },
    });
    const chalkBoard = boardFor(chalkNoWaiver);
    const chalkShortlist = buildProposerShortlist({ snapshot: chalkNoWaiver, boardFreshness: chalkBoard });
    expect(chalkShortlist.offeredRowIds).not.toContain('R2');
    expect(chalkShortlist.dropped.find((row) => row.rowId === 'R2')).toMatchObject({
      reason: 'engine_veto',
      detail: expect.stringContaining('price_too_short'),
    });

    const waiver = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R2: { market: 'ML', side: 'home', p_final: 0.6, ev_percentage: 5.5, price_american: -230 },
      },
    });
    const waiverBoard = boardFor(waiver);
    const waiverShortlist = buildProposerShortlist({ snapshot: waiver, boardFreshness: waiverBoard });
    expect(waiverShortlist.offeredRowIds).toContain('R2');

    const atExistingBoundary = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R2: { market: 'ML', side: 'home', p_final: 0.6, ev_percentage: 2.6, price_american: -220 },
      },
    });
    const boundaryBoard = boardFor(atExistingBoundary);
    const boundaryShortlist = buildProposerShortlist({ snapshot: atExistingBoundary, boardFreshness: boundaryBoard });
    expect(boundaryShortlist.offeredRowIds).toContain('R2');
  });

  it('caps the shortlist at 16 rows in R# order with over_shortlist_cap', () => {
    const games: GameSpec[] = Array.from({ length: 20 }, (_, index) => {
      const rowId = `R${index + 1}`;
      return {
        id: `nba-${index + 1}`,
        away: `Away ${index + 1}`,
        home: `Home ${index + 1}`,
        rows: [{ rowId, label: `SPR Home ${index + 1} -2.5(-110)` }],
      };
    });
    const rowMath: Record<string, RowMathSpec> = {};
    for (let index = 1; index <= 20; index += 1) {
      rowMath[`R${index}`] = {
        market: 'SPR',
        side: 'home',
        p_final: 0.56,
        ev_percentage: 2.4,
        price_american: -110,
        model_spread_a: 0,
      };
    }
    const snapshot = makeSnapshot({ games, rowMath });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(PROPOSER_SHORTLIST_MAX_ROWS).toBe(16);
    expect(shortlist.offeredRowIds).toEqual(Array.from({ length: 16 }, (_, index) => `R${index + 1}`));
    expect(shortlist.capApplied).toBe(true);
    expect(shortlist.offeredEventIds).toHaveLength(16);
    expect(shortlist.dropped).toHaveLength(4);
    expect(shortlist.dropped.map((row) => row.rowId)).toEqual(['R17', 'R18', 'R19', 'R20']);
    for (const row of shortlist.dropped) {
      expect(row).toEqual({ rowId: row.rowId, reason: 'over_shortlist_cap', detail: 'cap=16' });
    }

    const legacy = buildProposerShortlist({ snapshot, boardFreshness: board, maxRows: 3 });
    expect(legacy.offeredRowIds).toEqual(['R1', 'R2', 'R3']);
    expect(legacy.capApplied).toBe(true);
  });

  it('keeps the legacy full slate only when row_math is absent', () => {
    const snapshot = makeSnapshot({ omitRowMath: true });
    const shortlist = buildProposerShortlist({ snapshot });
    expect(shortlist.bypassed).toBe(true);
    expect(shortlist.bypassReason).toBe('row_math_missing');
    expect(shortlist.capApplied).toBe(false);
    expect(shortlist.dropped).toEqual([]);
    expect(shortlist.offeredRowIds).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    expect(shortlist.offeredEventIds).toEqual(['nba-1', 'nfl-1', 'nhl-1']);
    expect(shortlist.headers).toHaveLength(3);
    expect(shortlist.entries).toHaveLength(3);
    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer').prompt;
    expect(prompt).toContain('R1 SPR Home One -2.5(-110)');
    expect(prompt).toContain('R6 ML Home Three(-130)');
  });

  it('returns an empty shortlist with no_gate_eligible_rows when zero rows qualify', () => {
    const rowMath = defaultRowMath();
    for (const key of Object.keys(rowMath)) {
      rowMath[key] = { ...rowMath[key]!, ev_percentage: 0.1 };
    }
    const snapshot = makeSnapshot({ rowMath });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).toEqual([]);
    expect(shortlist.offeredEventIds).toEqual([]);
    expect(shortlist.headers).toEqual([]);
    expect(shortlist.entries).toEqual([]);
    expect(shortlist.bypassed).toBe(false);
    expect(shortlist.bypassReason).toBe('no_gate_eligible_rows');
    expect(shortlist.capApplied).toBe(false);
    expect(shortlist.dropped).toHaveLength(6);
    expect(shortlist.dropped.every((row) => row.reason === 'engine_veto')).toBe(true);
    const slate = buildSlateSection(snapshot, board);
    expect(slate.gameCount).toBe(0);
    expect(slate.text).toContain('no_gate_eligible_rows');
    expect(slate.text).not.toContain('R1 SPR');
    expect(slate.text).not.toContain('R6 ML');
  });

  it('filters context and dossier Rows lines to the offered rows', () => {
    const snapshot = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R2: { ...defaultRowMath().R2, edge_withheld: 'model_disagrees_market' },
      },
    });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).not.toContain('R2');
    expect(shortlist.offeredEventIds).toEqual(['nba-1', 'nfl-1', 'nhl-1']);
    const prompt = buildProposerSeatPrompt(snapshot, 'a2', 'Market Proposer', undefined, undefined, board).prompt;
    expect(prompt).toContain('Rows: R1:SPR Home One -2.5(-110)');
    expect(prompt).not.toContain('R2:ML Home One(-140)');
    expect(prompt).not.toContain('R2 ML Home One(-140)');

    const contextText = [
      '=== MATCHUP & ENVIRONMENTAL INTEL ===',
      'Matchup: Away One @ Home One [basketball_nba, nba-1, 2026-12-27T19:00:00.000Z]',
      'Matchup: Away Two @ Home Two [basketball_nba, nfl-1, 2026-12-27T19:00:00.000Z]',
      '',
      '=== CRITICAL INJURIES & SCRATCHES ===',
      '[nba-1] Away One @ Home One: Home: J. Smith (questionable, ankle)',
      '[nfl-1] Away Two @ Home Two: Home: J. Smith (questionable, ankle)',
      '',
      '=== GAME DOSSIER: nba-1 ===',
      'Rows: R1:SPR Home One -2.5(-110) | R2:ML Home One(-140)',
      'Market: SPR Home One -2.5(-110) / ML Home One(-140) | as of 2026-12-27T14:30:00.000Z',
      '',
      '=== GAME DOSSIER: nfl-1 ===',
      'Rows: R3:SPR Home Two -1.5(-110) | R4:TOT Over 44.5(-110)',
      'Market: SPR Home Two -1.5(-110) | as of 2026-12-27T14:30:00.000Z',
    ].join('\n');
    const filtered = filterContextTextToShortlist(contextText, ['nba-1'], ['R1']);
    expect(filtered).toContain('Matchup: Away One @ Home One');
    expect(filtered).not.toContain('Matchup: Away Two @ Home Two');
    expect(filtered).toContain('[nba-1] Away One @ Home One');
    expect(filtered).not.toContain('[nfl-1]');
    expect(filtered).toContain('=== GAME DOSSIER: nba-1 ===');
    expect(filtered).toContain('Rows: R1:SPR Home One -2.5(-110)');
    expect(filtered).not.toContain('R2:ML Home One(-140)');
    expect(filtered).not.toContain('=== GAME DOSSIER: nfl-1 ===');
  });

  it('gives both seats the same shortlist, keeps the full board for critic/manager, and locks 3 legs from 3 distinct eligible events', () => {
    const snapshot = makeSnapshot({
      rowMath: {
        ...defaultRowMath(),
        R2: { ...defaultRowMath().R2, edge_withheld: 'model_disagrees_market' },
        R6: { ...defaultRowMath().R6, ev_percentage: null },
      },
    });
    const board = boardFor(snapshot);
    const shortlist = buildProposerShortlist({ snapshot, boardFreshness: board });
    expect(shortlist.offeredRowIds).toEqual(['R1', 'R3', 'R4', 'R5']);
    expect(shortlist.offeredEventIds).toHaveLength(3);

    const a1 = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
    const a2 = buildProposerSeatPrompt(snapshot, 'a2', 'Market Proposer', undefined, undefined, board).prompt;
    const slateOf = (prompt: string) =>
      prompt.slice(prompt.indexOf('Game Slate:'), prompt.indexOf('Row Freshness ('));
    expect(slateOf(a1)).toBe(slateOf(a2));
    for (const offered of ['R1', 'R3', 'R4', 'R5']) {
      expect(slateOf(a1)).toContain(offered);
    }
    expect(slateOf(a1)).not.toContain('R2:ML Home One');
    expect(slateOf(a1)).not.toContain('R6:ML Home Three');

    const dossier = parseSnapshotUnifiedDossier(snapshot.data);
    const analystReports = [
      [JSON.stringify({ seat: 'a1', picks: [{ row: 'R1', note: 'fresh leg' }], parlay: { rows: ['R1', 'R3', 'R5'], targetFit: 'in' }, status: 'ok' })],
      [JSON.stringify({ seat: 'a2', picks: [{ row: 'R3', note: 'fresh leg' }], parlay: { rows: ['R1', 'R3', 'R5'], targetFit: 'in' }, status: 'ok' })],
    ];
    const blackboard = buildBlackboard({
      brief: snapshot.task,
      data: snapshot.data,
      analysts: [] as any[],
      allAnalystReports: analystReports,
      degraded: [],
      unifiedDossier: dossier,
      eventIds: snapshot.eventIds,
    });
    const criticPrompt = buildCriticSeatPrompt(blackboard, []).prompt;
    const managerPrompt = buildManagerSeatPrompt(snapshot, blackboard, { id: 'manager', role: 'GodView Compiler' }).prompt;
    for (const prompt of [criticPrompt, managerPrompt]) {
      expect(prompt).toContain('R2');
      expect(prompt).toContain('R6');
      expect(prompt).toContain('ML Home Three(-130)');
    }

    const pick = buildLockedPick({
      report: {
        tool: 'shadow-swarm',
        runId: 'run-shortlist-lock',
        finalStatus: 'ok',
        finalManagerResult: {
          ui_title: 'Shortlist lock card',
          summary: 'Shortlist lock test.',
          picks: [
            { row: 'R1', reason: 'eligible row 1' },
            { row: 'R3', reason: 'eligible row 3' },
            { row: 'R5', reason: 'eligible row 5' },
          ],
          wageringPass: false,
          winProbability: 0.71,
          criticApproved: true,
          scorecards: [],
          components: [],
          metadata: { dataIgnored: [], missingData: [], nextChanges: [] },
        },
        seats: [],
        lessons: null,
      } as any,
      snapshot,
      date: DATE,
      lessons: null,
      now: NOW,
    });
    expect(pick.status).toBe('locked');
    expect(pick.legs).toHaveLength(3);
    const eventIds = new Set(pick.legs.map((leg) => leg.eventId));
    expect(eventIds.size).toBe(3);
    expect(shortlist.offeredEventIds).toEqual(expect.arrayContaining([...eventIds]));
  });
});
