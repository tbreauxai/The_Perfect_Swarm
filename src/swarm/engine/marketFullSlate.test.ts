import { describe, expect, it } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import { formatUnifiedPerGameDossier, type UnifiedGameDossierEntry, type UnifiedSlateDossier } from './unifiedDossier.ts';
import { seatBudget } from '../promptFitPolicy.ts';
import { PROVIDER_LIMITS } from '../providers/limiter.ts';
import { synthesizeDomainPersonas } from './personaSynthesizer.ts';
import { ANALYST_PROMPT_TOKEN_BUDGET } from './constants.ts';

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

// 20 games / 131 rows: 11 games with 7 options and 9 games with 6 options.
function buildFullSlateFixture() {
  let nextRow = 1;
  const headers: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const allEventIds: string[] = [];
  const allRowIds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const eventId = eventIdFor(i);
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
    const aligned = i >= 12;
    entries.push({
      eventId,
      matchup: `Away Team ${i} @ Home Team ${i}`,
      sport: SPORTS[i]!,
      rows: dossierRows.join(' | '),
      fundamentals: `Home (H${i}): W-L ${aligned ? '8-2' : '5-5'} | PF/PA ${i < 16 ? '78.4 / 69.1' : '118.0 / 109.0'} | Net Margin ${aligned ? '9.2' : '0.4'} | L5: ${aligned ? '4-1 WWWLW' : '3-2 WLWLW'} | Away (A${i}): W-L ${aligned ? '2-8' : '5-5'} | PF/PA 68.2 / 74.3 | Net Margin -${aligned ? '9.2' : '0.4'} | L5: 1-4 LLLWL`,
      injuries: i < 2
        ? `Summary: Home ${i} (1 OUT, 3 Q) vs Away ${i} (0 OUT, 2 Q) | Health Balance: uncertain_questionable (Home ${i}: 3 Q)`
        : aligned
          ? `Summary: Home ${i} (0 OUT, 0 Q) vs Away ${i} (3 OUT, 0 Q) | Health Balance: home_advantage (Home ${i}) | Away key OUTs: G1, G2, F1`
          : `Summary: Home ${i} (1 OUT, 0 Q) vs Away ${i} (1 OUT, 0 Q) | Health Balance: symmetric`,
      market: aligned
        ? `Spread: Open -3.5 -> Latest -5.5 (-110/-110) | Steam: TOWARD Home ${i} | AGAINST Away ${i} | Books: 3 | Divergence: multi_book_aligned`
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

type LiveShapeGame = {
  eventId: string;
  sport: string;
  away: string;
  home: string;
  healthTag: 'uncertain_questionable' | 'symmetric' | 'home_advantage' | 'away_advantage';
};

// Live wf-1797482495195 shape: 20 games (8 NBA, 8 college, 2 NFL, 2 NHL), 131 rows,
// live market lines with prices + Divergence: fanduel_taxed, and all four Health Balance tags.
function buildLiveShapeFixture() {
  const games: LiveShapeGame[] = [
    { eventId: 'nba-401910117', sport: 'basketball_nba', away: 'Washington Wizards', home: 'Boston Celtics', healthTag: 'uncertain_questionable' },
    { eventId: 'nba-401910118', sport: 'basketball_nba', away: 'New York Knicks', home: 'Indiana Pacers', healthTag: 'uncertain_questionable' },
    { eventId: 'nba-401910119', sport: 'basketball_nba', away: 'Los Angeles Lakers', home: 'Golden State Warriors', healthTag: 'symmetric' },
    { eventId: 'nba-401910120', sport: 'basketball_nba', away: 'Denver Nuggets', home: 'Oklahoma City Thunder', healthTag: 'home_advantage' },
    { eventId: 'nba-401910121', sport: 'basketball_nba', away: 'Minnesota Timberwolves', home: 'Houston Rockets', healthTag: 'away_advantage' },
    { eventId: 'nba-401910122', sport: 'basketball_nba', away: 'Cleveland Cavaliers', home: 'Milwaukee Bucks', healthTag: 'uncertain_questionable' },
    { eventId: 'nba-401910123', sport: 'basketball_nba', away: 'Dallas Mavericks', home: 'Phoenix Suns', healthTag: 'home_advantage' },
    { eventId: 'nba-401910124', sport: 'basketball_nba', away: 'Miami Heat', home: 'Chicago Bulls', healthTag: 'symmetric' },
    { eventId: 'college-basketball-401910125', sport: 'college_basketball', away: 'Duke Blue Devils', home: 'North Carolina Tar Heels', healthTag: 'away_advantage' },
    { eventId: 'college-basketball-401910126', sport: 'college_basketball', away: 'Kansas Jayhawks', home: 'Kentucky Wildcats', healthTag: 'home_advantage' },
    { eventId: 'college-basketball-401910127', sport: 'college_basketball', away: 'Gonzaga Bulldogs', home: 'UConn Huskies', healthTag: 'uncertain_questionable' },
    { eventId: 'college-basketball-401910128', sport: 'college_basketball', away: 'Arizona Wildcats', home: 'UCLA Bruins', healthTag: 'symmetric' },
    { eventId: 'college-basketball-401910129', sport: 'college_basketball', away: 'Baylor Bears', home: 'Houston Cougars', healthTag: 'home_advantage' },
    { eventId: 'college-basketball-401910130', sport: 'college_basketball', away: 'Purdue Boilermakers', home: 'Michigan State Spartans', healthTag: 'away_advantage' },
    { eventId: 'college-basketball-401910131', sport: 'college_basketball', away: 'Tennessee Volunteers', home: 'Alabama Crimson Tide', healthTag: 'symmetric' },
    { eventId: 'college-basketball-401910132', sport: 'college_basketball', away: 'Iowa State Cyclones', home: 'Marquette Golden Eagles', healthTag: 'uncertain_questionable' },
    { eventId: 'nfl-401910133', sport: 'americanfootball_nfl', away: 'San Francisco 49ers', home: 'Minnesota Vikings', healthTag: 'home_advantage' },
    { eventId: 'nfl-401910134', sport: 'americanfootball_nfl', away: 'Buffalo Bills', home: 'Kansas City Chiefs', healthTag: 'away_advantage' },
    { eventId: 'nhl-401910135', sport: 'icehockey_nhl', away: 'New York Islanders', home: 'St. Louis Blues', healthTag: 'symmetric' },
    { eventId: 'nhl-401910136', sport: 'icehockey_nhl', away: 'Toronto Maple Leafs', home: 'Boston Bruins', healthTag: 'uncertain_questionable' },
  ];
  const headers: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const allEventIds: string[] = [];
  const allRowIds: string[] = [];
  const expectedTags: Record<string, LiveShapeGame['healthTag']> = {};
  let nextRow = 1;
  games.forEach((game, i) => {
    allEventIds.push(game.eventId);
    expectedTags[game.eventId] = game.healthTag;
    const optionCount = i < 11 ? 7 : 6;
    const opts: string[] = [];
    const dossierRows: string[] = [];
    for (let k = 0; k < optionCount; k++) {
      const rowId = `R${nextRow++}`;
      allRowIds.push(rowId);
      const side = k % 2 === 0 ? game.home : game.away;
      const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : k < 6 ? 'TOT' : 'ALT';
      const line = k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : k === 5 ? 'U 221.5 (-110)' : '+145 (-110)';
      opts.push(`${rowId} ${market} ${side} ${line}`);
      dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
    }
    headers.push(`event_id=${game.eventId} | sport=${game.sport} | ${game.away} @ ${game.home} | commence=2026-12-16T02:${String(i).padStart(2, '0')}:00Z | options: ${opts.join(', ')}`);
    const awayOut = game.healthTag === 'away_advantage' ? 3 : 1;
    const awayQ = game.healthTag === 'uncertain_questionable' ? 2 : 0;
    const homeOut = game.healthTag === 'home_advantage' ? 3 : 0;
    const homeQ = game.healthTag === 'uncertain_questionable' ? 1 : 0;
    const healthDetail = game.healthTag === 'uncertain_questionable'
      ? ` (${game.away}: ${awayQ} Q)`
      : game.healthTag === 'home_advantage'
        ? ` (${game.home}, +3.0 impact edge)`
        : game.healthTag === 'away_advantage'
          ? ` (${game.away}, +3.0 impact edge)`
          : '';
    const multiMove = i % 2 === 1;
    const market = multiMove
      ? `[MARKET MOVEMENT: ${game.eventId} | spread]\nOpen: home ${game.home} -3.5 (-110) -> Current: home ${game.home} -5.5 (-110) | Delta: -2\nSteam: TOWARD home ${game.home} (-3.5 -> -5.5, 2.0 pts) | AGAINST away ${game.away} (+3.5 -> +5.5) | Divergence: fanduel_taxed`
      : `[MARKET MOVEMENT: ${game.eventId} | spread] 1 snapshot, no history.\nCurrent: home ${game.home} -3.5 (-110) | as of 2026-12-16T03:00:00Z (2h ago)\nSteam: neutral (0 pts) | Divergence: fanduel_taxed`;
    entries.push({
      eventId: game.eventId,
      matchup: `${game.away} @ ${game.home}`,
      sport: game.sport,
      rows: dossierRows.join(' | '),
      fundamentals: `[MATCHUP FUNDAMENTALS: ${game.eventId}]\nHome (${game.home}): W-L ${i >= 10 ? '8-2' : '5-5'} | PF/PA 118.0 / 109.0 | Net Margin ${i >= 10 ? '9.2' : '0.4'} | L5: ${i >= 10 ? '4-1 WWWLW' : '3-2 WLWLW'}\nAway (${game.away}): W-L ${i >= 10 ? '2-8' : '5-5'} | PF/PA 109.0 / 118.0 | Net Margin -${i >= 10 ? '9.2' : '0.4'} | L5: ${i >= 10 ? '1-4 LLLWL' : '3-2 LWLWL'}`,
      injuries: `[INJURY & ROSTER DELTA: ${game.eventId}]\nSummary: ${game.away} (${awayOut} OUT, ${awayQ} Q) vs ${game.home} (${homeOut} OUT, ${homeQ} Q) | Health Balance: ${game.healthTag}${healthDetail} | ${game.away} key OUTs: G1, F1`,
      market,
      hasDirectionalSteam: multiMove,
      outCountDiff: game.healthTag === 'home_advantage' ? 3 : game.healthTag === 'away_advantage' ? -3 : 0,
      netMarginGap: i >= 10 ? 18.4 : 0.8
    });
  });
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
  return { board, dossier, events: allEventIds, rows: allRowIds, expectedTags };
}

type LiveShapeFixture = ReturnType<typeof buildLiveShapeFixture>;

function buildSingleGameLiveFixture(): LiveShapeFixture {
  const fixture = buildLiveShapeFixture();
  const eventId = fixture.events[0]!;
  const headerLine = fixture.board.split('\n')[0]!;
  const entry = fixture.dossier.entries[0]!;
  const rows = Array.from(entry.rows!.matchAll(/\bR\d+\b/g)).map(m => m[0]);
  return {
    board: headerLine,
    dossier: {
      ...fixture.dossier,
      active_event_ids: [eventId],
      sections: fixture.dossier.sections.filter(s => s.event_id === eventId),
      entries: [entry],
      coveredEventIds: [eventId],
      gapEventIds: [],
      fundamentalsGapEventIds: [],
      marketGapEventIds: [],
      dataGaps: []
    },
    events: [eventId],
    rows,
    expectedTags: { [eventId]: fixture.expectedTags[eventId]! }
  };
}

function buildSingleGameL60LiveFixture(): LiveShapeFixture {
  const fixture = buildSingleGameLiveFixture();
  const eventId = fixture.events[0]!;
  const entry = fixture.dossier.entries[0]!;
  entry.fundamentals = [
    `[MATCHUP FUNDAMENTALS: ${eventId}]`,
    'Season: Home (Boston Celtics): 18-12 (60.0%) | Away (Washington Wizards): 9-21 (30.0%)',
    'Home (Boston Celtics): W-L 18-12 | PF/PA 118.0 / 109.0 | Net Margin +8.8 | L5: 4-1 WWWLW | Home 11-4 | Rest: 2 days',
    'Away (Washington Wizards): W-L 9-21 | PF/PA 109.0 / 118.0 | Net Margin -8.8 | L5: 1-4 LLLWL | Away 3-13 | Rest: 1 day, back-to-back',
    'H2H: Boston Celtics 7-3 last 10, 4-1 last 5 at home | Last 10: Boston Celtics 7-3, Washington Wizards 2-8.'
  ].join('\n');
  entry.injuries = [
    `[INJURY & ROSTER DELTA: ${eventId}]`,
    'Summary: Washington Wizards (1 OUT, 2 Q) vs Boston Celtics (0 OUT, 1 Q) | Health Balance: uncertain_questionable (Washington Wizards: 2 Q) | Washington Wizards key OUTs: G1, F1',
    'Washington Wizards: Kyle Kuzma (OUT - hamstring), Corey Kispert (QUESTIONABLE - ankle), Bilal Coulibaly (QUESTIONABLE - wrist)',
    'Boston Celtics: Jrue Holiday (QUESTIONABLE - shoulder)'
  ].join('\n');
  entry.market = [
    `[MARKET MOVEMENT: ${eventId} | spread]`,
    'STALE: line and consensus older than 6h - do not use for a pick',
    'Open: home Boston Celtics -2.5 (-110) -> Current: home Boston Celtics -3.5 (-110) | Total: O 221.5 (-110) / U 221.5 (-110)',
    'Moneyline: home Boston Celtics -165 / away Washington Wizards +140 | Consensus median: home -160 (devig 60.2%) | as of 2026-12-16T03:00:00Z (2h ago)',
    'Steam: neutral (0 pts) | Divergence: fanduel_taxed'
  ].join('\n');
  return fixture;
}

function buildSingleGameTask(): string {
  return [
    "Analyze today's single-game slate and return the best pick",
    'Operational Mode: PREGAME SLATE CHAT',
    'Risk Profile: BALANCED',
    'INJURY & PARLAY CALIBRATION: Confirmed OUTs are priced in. Pick a 2- to 3-leg parlay when valid; do not force a play.',
    'PICK OUTPUT CONTRACT: Output strict JSON with analysis, picks, and scorecards citing R#. Each slate row has an id (R1..Rn). Cite rows by id in scorecards and picks.'
  ].join('\n');
}

function buildCompactPersonaContext(seat = 'a2') {
  const universalFrame = {
    format: 'compact_slate',
    isCompactSlate: true,
    rowCount: 0,
    columns: [],
    rows: [],
    factLedger: { rowIds: [], corroboratedNumbers: [], rollups: [] }
  } as any;
  const personaPlan = synthesizeDomainPersonas({
    task: 'Analyze the compact slate and return a betting card.',
    universalFrame,
    analysts: [{ id: seat, role: 'Market Proposer' }]
  });
  const distilledGuardrailsBlock = [
    '=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ===',
    'Confidence: 80% | Category: failure_reflection',
    'Rule: L59 guardrail: confirm starting lineups before locking player props.',
    'Trigger: domain=basketball_nba lineup changes',
    'Verification Check: Check the official lineup feed before finalizing.'
  ].join('\n');
  return { universalFrame, personaPlan, distilledGuardrailsBlock };
}

// L40b live-retest shape: 20 games / 131 rows with the row-length + book-marker delta
// that produced 3 valid pages at 5,551/5,578/5,499 chars but 7,096 estimated tokens
// (over Groq's 6,600 total cap) on main a19539b2.
function buildHeavyLiveRetestFixture(): LiveShapeFixture {
  const fixture = buildLiveShapeFixture();
  for (const entry of fixture.dossier.entries) {
    if (entry.rows) {
      entry.rows = entry.rows.split(' | ').map(seg => `${seg}xxxxxx|FD`).join(' | ');
    }
  }
  return fixture;
}

async function runBettingSeatWithCalls(
  fixture: LiveShapeFixture,
  input: {
    task?: string;
    historicalContext?: string;
    seat?: string;
    role?: string;
    provider?: string;
    modelName?: string;
    scorecardMode?: boolean;
    personaPlan?: any;
    distilledGuardrailsBlock?: string;
    universalFrame?: any;
  } = {}
) {
  const seat = input.seat ?? 'market';
  const role = input.role ?? 'Market Proposer';
  const provider = input.provider ?? 'groq';
  const modelName = input.modelName ?? (provider === 'groq' ? 'openai/gpt-oss-120b' : 'nvidia/nemotron-3-super-120b-a12b');
  const scorecardMode = input.scorecardMode ?? true;
  const calls: Array<{ system: string; prompt: string; config: any }> = [];
  const visibility: any[] = [];
  let systemInstruction = '';
  const analyst = {
    id: seat,
    role,
    provider,
    modelName,
    setSystemInstruction(value: string) {
      systemInstruction = value;
    },
    getSystemInstruction() {
      return systemInstruction;
    },
    async run(prompt: string, _context: unknown, config: any) {
      calls.push({ system: systemInstruction, prompt, config });
      const eventMatches = fixture.events.filter(id => prompt.includes(`event_id=${id}`));
      const rowMatch = prompt.match(/Rows:[^\n]*?\b(R\d+)\b/)?.[1] || prompt.match(/\bR\d+\b/)?.[0] || 'R1';
      if (!scorecardMode) {
        return JSON.stringify({
          seat,
          insights: [`${rowMatch} supported by dossier`],
          anomalies: [],
          summary: `Analyzed ${eventMatches.length} game(s)`,
          analysis: `Dossier-backed read for ${eventMatches[0] || 'slate'}`,
          picks: [{ row: rowMatch, side: 'home', reason: 'dossier edge' }]
        });
      }
      return JSON.stringify({
        seat,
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
    task: input.task || 'Analyze today\'s full 20-game slate and build the best parlay',
    chunks: [fixture.board],
    profile: {},
    historicalContext: input.historicalContext || '',
    targetAppId: 'test-app',
    context: new SwarmContext(),
    toolRegistry: new ToolRegistry([]),
    analystClusterMap: new Map(),
    bypassCache: true,
    scorecardMode,
    unifiedDossier: fixture.dossier,
    eventIds: fixture.events,
    ...(input.personaPlan ? { personaPlan: input.personaPlan } : {}),
    ...(input.distilledGuardrailsBlock ? { distilledGuardrailsBlock: input.distilledGuardrailsBlock } : {}),
    ...(input.universalFrame ? { universalFrame: input.universalFrame } : {}),
    settings: { appId: 'test-app' } as any,
    onSeatVisibility: (entry) => visibility.push(entry)
  });
  const result: any = await executeAnalyst(analyst as any, fixture.board, 0);
  return { calls, result, visibility };
}

async function runMarketSeatWithCalls(
  fixture: LiveShapeFixture,
  input: { task?: string; historicalContext?: string } = {}
) {
  return runBettingSeatWithCalls(fixture, input);
}

describe('L27 Market Proposer full-slate delivery on tight providers', () => {
  it('L27c: keeps Health Balance, compact prices, Steam, Divergence, and standard headers on live-shape 20-game Groq slate', async () => {
    const fixture = buildLiveShapeFixture();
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

    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate and build the best parlay',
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

    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);
    const budgetChars = seatBudget('groq').maxPromptChars;
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(calls.every(c => (c.prompt.match(/event_id=/g) || []).length <= 10)).toBe(true);
    expect(totalInputTokens).toBeLessThanOrEqual(calls.length * 6600);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).not.toMatch(/=== GAME DOSSIER: [^\n]+ \([^\n]+\) ===/);
    }
    let checkedMarkets = 0;
    for (const eventId of fixture.events) {
      const promptForGame = calls.find(c => c.prompt.includes(`event_id=${eventId}`))?.prompt;
      expect(promptForGame).toBeTruthy();
      expect(promptForGame).toContain(`=== GAME DOSSIER: ${eventId} ===`);
      const block = promptForGame!.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      expect(block).toBeTruthy();
      expect(block).toContain('Fundamentals:');
      expect(block).toContain('Rows:');
      const injuriesLine = block.match(/Injuries:.*/)?.[0] || '';
      expect(injuriesLine).toContain(`Health Balance: ${fixture.expectedTags[eventId]}`);
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toBeTruthy();
      expect(marketLine).toContain('Divergence: fanduel_taxed');
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      checkedMarkets++;
    }
    expect(checkedMarkets).toBe(20);
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
  }, 20000);

  it('L27c: tight fallback keeps compact prices, Steam, and Divergence (or none)', () => {
    const fixture = buildLiveShapeFixture();
    const entries = [
      fixture.dossier.entries[0]!,
      { ...fixture.dossier.entries[1]!, market: fixture.dossier.entries[1]!.market!.replace(/\s*\|\s*Divergence:[^|]*/i, '') }
    ];
    const formatted = formatUnifiedPerGameDossier(entries, 950, {
      preserveOrder: true,
      omitIndexHeader: true,
      compactInjuriesOnTightBudget: true,
      keepRowsOnTightBudget: true
    });

    expect(formatted.truncated).toBe(false);
    expect(formatted.sectionsIncluded).toBe(2);
    for (const entry of entries) {
      const block = formatted.text.split(`=== GAME DOSSIER: ${entry.eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toBeTruthy();
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
    }
    const withDivergence = formatted.text.split(`=== GAME DOSSIER: ${entries[0]!.eventId} ===`)[1]?.split('\n\n=== ')[0]?.match(/Market:.*/)?.[0] || '';
    const withoutDivergence = formatted.text.split(`=== GAME DOSSIER: ${entries[1]!.eventId} ===`)[1]?.split('\n\n=== ')[0]?.match(/Market:.*/)?.[0] || '';
    expect(withDivergence).toContain('Divergence: fanduel_taxed');
    expect(withoutDivergence).toContain('Divergence: none');
  });

  it('L27c: fallback keeps all 7 games, rows, Health Balance, and market signals under a tight page budget', () => {
    const fixture = buildLiveShapeFixture();
    const entries = fixture.dossier.entries.slice(0, 7).map((entry, index) => ({
      ...entry,
      rows: entry.rows ? entry.rows.replace(/\s*\|\s*/g, '|') : entry.rows,
      ...(index === 0 && entry.market ? { market: entry.market.replace(/\s+/g, ' ').trim() } : {})
    }));
    const formatted = formatUnifiedPerGameDossier(entries, 2900, {
      preserveOrder: true,
      omitIndexHeader: true,
      compactInjuriesOnTightBudget: true,
      keepRowsOnTightBudget: true
    });

    expect(formatted.truncated).toBe(false);
    expect(formatted.sectionsIncluded).toBe(7);
    for (const entry of entries) {
      const header = `=== GAME DOSSIER: ${entry.eventId} ===`;
      expect(formatted.text).toContain(header);
      const block = formatted.text.split(header)[1]?.split('\n\n=== ')[0] || '';
      expect(block).toContain('Rows:');
      const injuriesLine = block.match(/Injuries:.*/)?.[0] || '';
      expect(injuriesLine).toContain('Health Balance:');
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toBeTruthy();
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      expect(marketLine).toContain('Divergence: fanduel_taxed');
    }
    for (const rowId of fixture.rows.slice(0, 49)) {
      expect(formatted.text).toContain(rowId);
    }
  });

  it('splits a 20-game Groq slate into bounded prompts covering every game and dossier block', async () => {
    const fixture = buildFullSlateFixture();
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

    // Every call stays inside Groq's seat budget, and the split's total input stays inside the TPM floor.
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

    // Every game appears in exactly one call with its own per-game dossier block.
    const seenEvents: string[] = [];
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId}`);
      expect(prompt).toContain('Fundamentals:');
      expect(prompt).toContain('Injuries:');
      expect(prompt).toContain('Market:');
      seenEvents.push(eventId);
    }
    expect(seenEvents).toEqual(fixture.events);
    // Per-game context survives in every part: records, health balance, steam and divergence.
    const promptFor = (i: number) => calls.find(c => c.prompt.includes(`event_id=${fixture.events[i]}`))!.prompt;
    expect(promptFor(0)).toContain('Health Balance: uncertain_questionable');
    expect(promptFor(0)).toContain('Steam: NEUTRAL');
    expect(promptFor(0)).toContain('Divergence: single_book');
    expect(promptFor(0)).toContain('Net Margin 0.4/-0.4');
    expect(promptFor(12)).toContain('Health Balance: home_advantage');
    expect(promptFor(12)).toContain('Steam: TOWARD Home 12');
    expect(promptFor(12)).toContain('Divergence: multi_book_aligned');
    expect(promptFor(12)).toContain('Net Margin 9.2/-9.2');
    // All 131 row IDs are visible across the split headers/dossiers.
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }

    // One merged seat result covers the whole slate and keeps picks from every part.
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(result.scorecard).toBeTruthy();
    expect(result.scorecard.picks.length).toBe(calls.length);
    const pickedRows = result.scorecard.picks.map((p: any) => p.row);
    expect(new Set(pickedRows).size).toBe(calls.length);

    // Visibility reports the full slate and full dossier, not one truncated slice.
    expect(visibility.length).toBe(1);
    expect(visibility[0].coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(visibility[0].coveredEventIds.length).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].rIdCount).toBe(131);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].inputChars).toBeGreaterThan(budgetChars);
    expect(visibility[0].inputChars).toBeLessThanOrEqual(calls.length * budgetChars);
  });

  it('keeps the single-call path for a huge provider that already fits all games and dossier', async () => {
    const fixture = buildFullSlateFixture().board;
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
    const fixtureData = buildFullSlateFixture();
    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate',
      chunks: [fixture],
      profile: {},
      historicalContext: '',
      targetAppId: 'test-app',
      context: new SwarmContext(),
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
      unifiedDossier: fixtureData.dossier,
      eventIds: fixtureData.events,
      settings: { appId: 'test-app' } as any
    });
    const result: any = await executeAnalyst(analyst as any, fixture, 0);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeLessThanOrEqual(4);
    const allPrompts = calls.join('\n');
    for (const eventId of fixtureData.events) {
      expect(allPrompts).toContain(`=== GAME DOSSIER: ${eventId}`);
    }
    expect(calls.every(p => (p.match(/event_id=/g) || []).length <= 10)).toBe(true);
    expect(result.coveredEventIds.length).toBe(20);
  });

  it('L40: heavy live-shape rows page all 20 games instead of the 11-row/0-dossier fallback', async () => {
    const fixture = buildLiveShapeFixture();
    // Reproduce the L29 live row-length delta: +6 chars on every row made 7-game pages
    // miss the old tight budget by a few chars, forcing 4 pages over TPM and the
    // single-prompt fallback (11 rows / 1,652 slate chars / 0 dossier sections).
    for (const entry of fixture.dossier.entries) {
      if (entry.rows) {
        entry.rows = entry.rows.split(' | ').map(seg => seg + 'xxxxxx').join(' | ');
      }
    }
    const calls: Array<{ system: string; prompt: string }> = [];
    const visibility: any[] = [];
    let systemInstruction = '';
    const analyst = {
      id: 'market',
      role: 'Market Proposer',
      provider: 'groq',
      modelName: 'openai/gpt-oss-120b',
      setSystemInstruction(value: string) { systemInstruction = value; },
      getSystemInstruction() { return systemInstruction; },
      async run(prompt: string) {
        calls.push({ system: systemInstruction, prompt });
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
    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate and build the best parlay',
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
    const budgetChars = seatBudget('groq').maxPromptChars;
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeLessThanOrEqual(4);
    const pageGameCounts = calls.map(c => (c.prompt.match(/event_id=/g) || []).length);
    expect(pageGameCounts.every(n => n >= 1 && n <= 10)).toBe(true);
    expect(pageGameCounts.reduce((a, b) => a + b, 0)).toBe(20);
    expect(totalInputTokens).toBeLessThanOrEqual(calls.length * 6600);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier');
    }

    const seenEvents: string[] = [];
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
      const block = prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      expect(block).toContain('Rows:');
      expect(block).toMatch(/Fundamentals: \S+/);
      const injuriesLine = block.match(/Injuries:.*/)?.[0] || '';
      expect(injuriesLine).toContain(`Health Balance: ${fixture.expectedTags[eventId]}`);
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toContain('Divergence: fanduel_taxed');
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      seenEvents.push(eventId);
    }
    expect(seenEvents).toEqual(fixture.events);
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }

    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(result.scorecard.picks.length).toBe(calls.length);
    expect(visibility.length).toBe(1);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].slateChars).toBeGreaterThan(1652);
    expect(visibility[0].rIdCount).toBe(131);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].inputChars).toBeGreaterThan(budgetChars);
    expect(visibility[0].inputChars).toBeLessThanOrEqual(calls.length * budgetChars);
  });

  it('L40b: real-shaped 20-game/131-row workload fits <=6,600 tokens and pages instead of the 11-row fallback', async () => {
    const fixture = buildHeavyLiveRetestFixture();
    const { calls, result, visibility } = await runMarketSeatWithCalls(fixture);
    const budgetChars = seatBudget('groq').maxPromptChars;
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );

    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeLessThanOrEqual(4);
    const pageCounts = calls.map(c => (c.prompt.match(/event_id=/g) || []).length);
    expect(pageCounts.every(n => n >= 1 && n <= 10)).toBe(true);
    expect(pageCounts.reduce((a, b) => a + b, 0)).toBe(20);
    expect(totalInputTokens).toBeGreaterThan(6000);
    expect(totalInputTokens).toBeLessThanOrEqual(calls.length * 6600);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier:');
      expect(call.prompt).toContain('=== GAME DOSSIER: ');
      expect(call.prompt).not.toContain('not fetched');
      for (const rule of ['Health Balance', 'uncertain_questionable', 'ml_home', 'Steam', 'Pillar 3']) {
        expect(call.system).toContain(rule);
      }
    }

    const seenEvents: string[] = [];
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
      const block = prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      expect(block).toContain('Rows:');
      expect(block).toMatch(/Fundamentals: \S+/);
      const injuriesLine = block.match(/Injuries:.*/)?.[0] || '';
      expect(injuriesLine).toContain(`Health Balance: ${fixture.expectedTags[eventId]}`);
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toContain('Divergence: fanduel_taxed');
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      seenEvents.push(eventId);
    }
    expect(seenEvents).toEqual(fixture.events);
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(result.scorecard.picks.length).toBe(calls.length);
    expect(visibility.length).toBe(1);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].rIdCount).toBe(131);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
  }, 20000);

  it('L77: paged planner keeps all 20 games, 131 rows, and required facts with >=500 tokens headroom', async () => {
    const fixture = buildHeavyLiveRetestFixture();
    const { calls, result, visibility } = await runMarketSeatWithCalls(fixture);
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );

    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeLessThanOrEqual(4);
    const pageCounts77 = calls.map(c => (c.prompt.match(/event_id=/g) || []).length);
    expect(pageCounts77.every(n => n >= 1 && n <= 10)).toBe(true);
    expect(pageCounts77.reduce((a, b) => a + b, 0)).toBe(20);
    expect(totalInputTokens).toBeLessThanOrEqual(calls.length * 6600);
    const budgetChars = seatBudget('groq').maxPromptChars;
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier:');
      expect(call.prompt).not.toContain('not fetched');
    }

    const seenEvents: string[] = [];
    const rowsLineIds: string[] = [];
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame).toHaveLength(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
      const block = prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      const rowsLine = block.match(/^Rows: .*$/m)?.[0] || '';
      const fixtureEntry = fixture.dossier.entries?.find(entry => entry.eventId === eventId);
      const expectedRowIds = Array.from((fixtureEntry?.rows || '').matchAll(/\bR\d+\b/g)).map(m => m[0]);
      const blockRowIds = Array.from(rowsLine.matchAll(/\bR\d+\b/g)).map(m => m[0]);
      expect(blockRowIds).toEqual(expectedRowIds);
      rowsLineIds.push(...blockRowIds);
      expect(block).toMatch(/Fundamentals: .*Net Margin/);
      const injuriesLine = block.match(/^Injuries: .*$/m)?.[0] || '';
      expect(injuriesLine).toContain(`Health Balance: ${fixture.expectedTags[eventId]}`);
      const marketLine = block.match(/^Market: .*$/m)?.[0] || '';
      expect(marketLine).toContain('Divergence: fanduel_taxed');
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      seenEvents.push(eventId);
    }
    expect(seenEvents).toEqual(fixture.events);
    expect(calls.flatMap(c => c.prompt.match(/=== GAME DOSSIER: /g) || [])).toHaveLength(20);
    expect(rowsLineIds).toHaveLength(131);
    expect(new Set(rowsLineIds).size).toBe(131);
    expect(new Set(rowsLineIds)).toEqual(new Set(fixture.rows));
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds).toHaveLength(20);
    expect(result.scorecard.picks.length).toBe(calls.length);
    expect(visibility.length).toBe(1);
    expect(visibility[0]?.fullSlateParts).toBe(calls.length);
    expect(visibility[0]?.fullSlateGames).toBe(20);
    expect(visibility[0]?.rIdCount).toBe(131);
    expect(visibility[0]?.dossierSectionsIncluded).toBe(20);
    expect(visibility[0]?.dossierTruncated).toBe(false);
  }, 20000);

  it('L27d: a1 sees all 20 games, 131 rows, and 20 full dossiers on real-shaped NVIDIA slate within limits', async () => {
    const fixture = buildHeavyLiveRetestFixture();
    const { calls, result, visibility } = await runBettingSeatWithCalls(fixture, {
      seat: 'a1',
      role: 'Quant Proposer',
      provider: 'nvidia'
    });
    const budget = seatBudget('nvidia');
    const maxInputTokens = PROVIDER_LIMITS.nvidia?.maxInputTokens ?? 8000;

    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeLessThanOrEqual(4);
    const pageCounts27d = calls.map(c => (c.prompt.match(/event_id=/g) || []).length);
    expect(pageCounts27d.every(n => n >= 1 && n <= 10)).toBe(true);
    expect(pageCounts27d.reduce((a, b) => a + b, 0)).toBe(20);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budget.maxPromptChars);
      expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(maxInputTokens);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier:');
      expect(call.prompt).toContain('=== GAME DOSSIER: ');
      expect(call.prompt).not.toContain('=== REMAINING SLATE (COMPACT SUMMARIES) ===');
    }

    // Every game appears exactly once with its own full dossier block and all mandatory signals.
    const seenEvents: string[] = [];
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
      const block = prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      expect(block).toContain('Rows:');
      expect(block).toMatch(/Fundamentals: \S+/);
      const injuriesLine = block.match(/Injuries:.*/)?.[0] || '';
      expect(injuriesLine).toContain(`Health Balance: ${fixture.expectedTags[eventId]}`);
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toContain('Divergence: fanduel_taxed');
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      seenEvents.push(eventId);
    }
    expect(seenEvents).toEqual(fixture.events);
    expect(calls.flatMap(c => c.prompt.match(/=== GAME DOSSIER: /g) || [])).toHaveLength(20);

    // All 131 row IDs are visible; no 7th-option rows are dropped from headers or dossier Rows.
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }
    expect(promptRowIds.size).toBeGreaterThanOrEqual(131);

    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(visibility.length).toBe(1);
    expect(visibility[0].rIdCount).toBe(131);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].dossierFullSectionsIncluded).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
  });

  // Real CPU work paging a 20-game slate (not a wait); 15s leaves headroom under loaded full-suite runs.
  it('L40b: pages instead of sending an oversized or truncated dossier-free 11-row single prompt', async () => {
    const fixture = buildLiveShapeFixture();
    const task = [
      'Analyze today\'s full 20-game slate and build the best parlay',
      'Operational Mode: PREGAME SLATE CHAT',
      'Risk Profile: OPTIMAL',
      'INJURY & PARLAY CALIBRATION: Confirmed OUTs are priced in. Pick a 2- to 3-leg parlay when valid; do not force a play.',
      'PICK OUTPUT CONTRACT: Output strict JSON with analysis, picks, and scorecards citing R#. Each slate row has an id (R1..Rn). Cite rows by id in scorecards and picks.'
    ].join('\n');
    const historicalContext = 'Retrieved lessons: - [lesson] prior-slate row: Fade public road favorites when steam moves against them and health balance is symmetric; confirm market divergence before finalizing parlay legs. Prefer home favorites with positive rest edge and healthy starters over public road sides in college basketball.';
    const { calls, result, visibility } = await runMarketSeatWithCalls(fixture, { task, historicalContext });
    const budgetChars = seatBudget('groq').maxPromptChars;

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(4);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier:');
      expect(call.prompt).toContain('=== GAME DOSSIER: ');
      expect(call.prompt).toContain('PICK OUTPUT CONTRACT');
      expect(call.prompt).toContain('Retrieved lessons');
    }
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      expect(promptsWithGame[0]!.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(result.scorecard.picks.length).toBe(calls.length);
    expect(visibility.length).toBe(1);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
  }, 15000);

  it('L41: single-game a2 on Groq keeps the GAME DOSSIER with Health Balance and market signals within limits', async () => {
    const fixture = buildSingleGameLiveFixture();
    const eventId = fixture.events[0]!;
    const task = buildSingleGameTask();
    const { calls, result, visibility } = await runBettingSeatWithCalls(fixture, { task });
    const budget = seatBudget('groq');
    const maxInputTokens = PROVIDER_LIMITS.groq?.maxInputTokens ?? 1500;

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budget.maxPromptChars);
    expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(maxInputTokens);
    expect(call.prompt).toContain('Game Slate:');
    expect(call.prompt).toContain(`event_id=${eventId}`);
    expect(call.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    const block = call.prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
    expect(block).toContain('Rows:');
    expect(block).toMatch(/Fundamentals: \S+/);
    expect(block).toContain('Health Balance: uncertain_questionable');
    const marketLine = block.match(/Market:.*/)?.[0] || '';
    expect(marketLine).toMatch(/-3\.5/);
    expect(marketLine).toContain('(-110)');
    expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
    expect(marketLine).toContain('Divergence: fanduel_taxed');
    for (const rowId of fixture.rows) {
      expect(call.prompt).toContain(rowId);
    }
    expect(result.coveredEventIds).toEqual([eventId]);
    expect(visibility).toHaveLength(1);
    expect(visibility[0].dossierChars).toBeGreaterThan(0);
    expect(visibility[0].dossierSectionsIncluded).toBe(1);
    expect(visibility[0].dossierFullSectionsIncluded).toBe(1);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(7);
  });

  it('L41: single-game a2 classic mode on Groq also keeps the dossier within limits', async () => {
    const fixture = buildSingleGameLiveFixture();
    const eventId = fixture.events[0]!;
    const { calls, visibility } = await runBettingSeatWithCalls(fixture, {
      task: buildSingleGameTask(),
      scorecardMode: false
    });
    const budget = seatBudget('groq');
    const maxInputTokens = PROVIDER_LIMITS.groq?.maxInputTokens ?? 1500;

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budget.maxPromptChars);
    expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(maxInputTokens);
    expect(call.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    expect(call.prompt).toContain('Health Balance: uncertain_questionable');
    expect(call.prompt).toMatch(/Market:.*Divergence: fanduel_taxed/);
    expect(visibility[0].dossierChars).toBeGreaterThan(0);
    expect(visibility[0].dossierSectionsIncluded).toBe(1);
    expect(visibility[0].dossierTruncated).toBe(false);
  });

  it('L41: single-game a2 and a1 on NVIDIA keep the full dossier within NVIDIA limits', async () => {
    const fixture = buildSingleGameLiveFixture();
    const eventId = fixture.events[0]!;
    const budget = seatBudget('nvidia');
    const maxInputTokens = PROVIDER_LIMITS.nvidia?.maxInputTokens ?? 8000;

    for (const { seat, role } of [
      { seat: 'a2', role: 'Market Proposer' },
      { seat: 'a1', role: 'Quant Proposer' }
    ]) {
      const { calls, visibility } = await runBettingSeatWithCalls(fixture, {
        seat,
        role,
        provider: 'nvidia',
        task: buildSingleGameTask()
      });
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budget.maxPromptChars);
      expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(maxInputTokens);
      expect(call.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
      const block = call.prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
      expect(block).toContain('Rows:');
      expect(block).toMatch(/Fundamentals: \S+/);
      expect(block).toContain('Health Balance: uncertain_questionable');
      const marketLine = block.match(/Market:.*/)?.[0] || '';
      expect(marketLine).toMatch(/-3\.5/);
      expect(marketLine).toContain('(-110)');
      expect(marketLine).toMatch(/\bSteam:\s*(?:neutral|TOWARD|AGAINST)\b/i);
      expect(marketLine).toContain('Divergence: fanduel_taxed');
      expect(visibility[0].dossierChars).toBeGreaterThan(0);
      expect(visibility[0].dossierSectionsIncluded).toBe(1);
      expect(visibility[0].dossierFullSectionsIncluded).toBe(1);
      expect(visibility[0].dossierTruncated).toBe(false);
    }
  });

  it('L59: compact-slate persona keeps a2 20-game full-slate paging with Game Slate and dossier', async () => {
    const fixture = buildHeavyLiveRetestFixture();
    const personaContext = buildCompactPersonaContext('a2');
    const { calls, result, visibility } = await runBettingSeatWithCalls(fixture, {
      ...personaContext,
      seat: 'a2',
      role: 'Market Proposer'
    });
    const budgetChars = seatBudget('groq').maxPromptChars;
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(calls.every(c => (c.prompt.match(/event_id=/g) || []).length <= 10)).toBe(true);
    expect(totalInputTokens).toBeLessThanOrEqual(calls.length * 6600);
    expect(calls[0]!.system).toContain('=== SPECIALIST PERSONA: Quantitative & Market Matchup Analyst ===');
    expect(calls[0]!.system).toContain('=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ===');
    expect(calls[0]!.system).toContain('L59 guardrail: confirm starting lineups before locking player props.');
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier:');
      expect(call.prompt).toContain('=== GAME DOSSIER: ');
    }
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      expect(promptsWithGame[0]!.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(131);
  });

  it('L60: compact-slate single-game a2 with persona keeps full 1,601-char dossier and L41 fields within Groq budget', async () => {
    const fixture = buildSingleGameL60LiveFixture();
    const eventId = fixture.events[0]!;
    const personaContext = buildCompactPersonaContext('a2');
    const fullDossier = formatUnifiedPerGameDossier(fixture.dossier.entries, 100000).text;
    expect(fullDossier.length).toBeGreaterThanOrEqual(1590);
    expect(fullDossier.length).toBeLessThanOrEqual(1610);

    const { calls, result, visibility } = await runBettingSeatWithCalls(fixture, {
      ...personaContext,
      task: buildSingleGameTask(),
      seat: 'a2',
      role: 'Market Proposer'
    });
    const budget = seatBudget('groq');
    const maxInputTokens = PROVIDER_LIMITS.groq?.maxInputTokens ?? 1500;

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budget.maxPromptChars);
    expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(maxInputTokens);
    expect(call.system).toContain('=== SPECIALIST PERSONA: Quantitative & Market Matchup Analyst ===');
    expect(call.system).toContain('Analytical Focus:');
    expect(call.system).toContain('=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ===');
    expect(call.system).toContain('L59 guardrail: confirm starting lineups before locking player props.');
    expect(call.system).toContain('Verification Check: Check the official lineup feed before finalizing.');
    expect(call.prompt).toContain('Game Slate:');
    expect(call.prompt).toContain(`event_id=${eventId}`);
    expect(call.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    const block = call.prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
    expect(block).toContain('Rows:');
    expect(block).toContain('Fundamentals: Season:');
    expect(block).toContain('L5: 4-1 WWWLW');
    expect(block).toContain('Rest: 2 days');
    expect(block).toContain('Rest: 1 day, back-to-back');
    expect(block).toContain('H2H: Boston Celtics 7-3 last 10');
    expect(block).toContain('Health Balance: uncertain_questionable');
    expect(block).toContain('Kyle Kuzma (OUT - hamstring)');
    expect(block).toContain('Corey Kispert (QUESTIONABLE - ankle)');
    expect(block).toContain('Bilal Coulibaly (QUESTIONABLE - wrist)');
    expect(block).toContain('Jrue Holiday (QUESTIONABLE - shoulder)');
    expect(block).toContain('STALE: line and consensus older than 6h - do not use for a pick');
    expect(block).toContain('Open: home Boston Celtics -2.5 (-110) -> Current: home Boston Celtics -3.5 (-110)');
    expect(block).toContain('Total: O 221.5 (-110) / U 221.5 (-110)');
    expect(block).toContain('Moneyline: home Boston Celtics -165 / away Washington Wizards +140');
    expect(block).toContain('Consensus median: home -160 (devig 60.2%)');
    expect(block).toContain('as of 2026-12-16T03:00:00Z');
    expect(block).toMatch(/Steam: neutral \(0 pts\) \| Divergence: fanduel_taxed/);
    for (const rowId of fixture.rows) {
      expect(call.prompt).toContain(rowId);
    }
    expect(result.coveredEventIds).toEqual([eventId]);
    expect(visibility).toHaveLength(1);
    expect(visibility[0].dossierChars).toBeGreaterThanOrEqual(1590);
    expect(visibility[0].dossierChars).toBeLessThanOrEqual(1610);
    expect(visibility[0].dossierChars).toBe(fullDossier.length);
    expect(visibility[0].dossierSectionsIncluded).toBe(1);
    expect(visibility[0].dossierFullSectionsIncluded).toBe(1);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(7);
  });

  it('L60: compact fallback reports truncated metadata and no full sections', async () => {
    const fixture = buildSingleGameL60LiveFixture();
    fixture.dossier.entries[0]!.fundamentals += `\nLongform notes: ${'extra detail '.repeat(700)}`;
    const personaContext = buildCompactPersonaContext('a2');
    const { calls, visibility } = await runBettingSeatWithCalls(fixture, {
      ...personaContext,
      task: buildSingleGameTask(),
      seat: 'a2',
      role: 'Market Proposer'
    });
    expect(calls).toHaveLength(1);
    expect(visibility).toHaveLength(1);
    expect(visibility[0].dossierChars).toBeGreaterThan(0);
    expect(visibility[0].dossierSectionsIncluded).toBe(0);
    expect(visibility[0].dossierFullSectionsIncluded).toBe(0);
    expect(visibility[0].dossierTruncated).toBe(true);
  });

  it('L59: compact-slate persona keeps single-game a2 Game Slate and dossier within Groq budget', async () => {
    const fixture = buildSingleGameLiveFixture();
    const eventId = fixture.events[0]!;
    const personaContext = buildCompactPersonaContext('a2');
    const { calls, result, visibility } = await runBettingSeatWithCalls(fixture, {
      ...personaContext,
      task: buildSingleGameTask(),
      seat: 'a2',
      role: 'Market Proposer'
    });
    const budget = seatBudget('groq');
    const maxInputTokens = PROVIDER_LIMITS.groq?.maxInputTokens ?? 1500;

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budget.maxPromptChars);
    expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(maxInputTokens);
    expect(call.system).toContain('=== SPECIALIST PERSONA: Quantitative & Market Matchup Analyst ===');
    expect(call.system).toContain('=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ===');
    expect(call.system).toContain('L59 guardrail: confirm starting lineups before locking player props.');
    expect(call.prompt).toContain('Game Slate:');
    expect(call.prompt).toContain(`event_id=${eventId}`);
    expect(call.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    const block = call.prompt.split(`=== GAME DOSSIER: ${eventId} ===`)[1]?.split('\n\n=== ')[0] || '';
    expect(block).toContain('Rows:');
    expect(block).toContain('Health Balance: uncertain_questionable');
    expect(block).toMatch(/Market:.*Divergence: fanduel_taxed/);
    for (const rowId of fixture.rows) {
      expect(call.prompt).toContain(rowId);
    }
    expect(result.coveredEventIds).toEqual([eventId]);
    expect(visibility).toHaveLength(1);
    expect(visibility[0].dossierChars).toBeGreaterThan(0);
    expect(visibility[0].dossierSectionsIncluded).toBe(1);
    expect(visibility[0].dossierFullSectionsIncluded).toBe(1);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(7);
  });

  it('keeps the dossier-backed 6-game analyst prompt under ANALYST_PROMPT_TOKEN_BUDGET without unused role rules', async () => {
    const full = buildLiveShapeFixture();
    const eventIds = full.events.slice(0, 6);
    const fixture: LiveShapeFixture = {
      ...full,
      board: full.board.split('\n').slice(0, 6).join('\n'),
      events: eventIds,
      rows: full.rows.slice(0, 42),
      dossier: {
        ...full.dossier,
        active_event_ids: eventIds,
        sections: full.dossier.sections.filter(section => eventIds.includes(section.event_id)),
        entries: full.dossier.entries.slice(0, 6),
        coveredEventIds: eventIds
      }
    };
    const task = [
      'Analyze today\'s full slate and build the best parlay',
      'Operational Mode: PREGAME SLATE CHAT',
      'Risk Profile: BALANCED',
      'INJURY & PARLAY CALIBRATION: Confirmed OUTs are priced in. Pick a 2- to 3-leg parlay when valid; do not force a play.',
      'PICK OUTPUT CONTRACT: Output strict JSON with analysis, picks, and scorecards citing R#. Each slate row has an id (R1..Rn). Cite rows by id in scorecards and picks.'
    ].join('\n');
    const { calls } = await runBettingSeatWithCalls(fixture, {
      task,
      seat: 'a2',
      role: 'Market Proposer',
      provider: 'nvidia',
      modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      scorecardMode: true
    });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const promptTokens = TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`);
    expect(promptTokens).toBeLessThanOrEqual(ANALYST_PROMPT_TOKEN_BUDGET);
    expect(call.system).not.toContain('CRITIC AUDIT:');
    expect(call.system).not.toContain('PULL BEFORE PASS:');
    expect(call.system).not.toContain('VETO STICKS:');
    expect(call.system).not.toContain('Output strictly valid JSON');
    expect(call.system).toContain('PARLAY & INJURY:');
    expect(call.system).toContain('Build 2-3 leg parlay');
    expect(call.prompt).toContain('Game Slate:');
    expect(call.prompt).toContain('Unified Matchup Dossier');
    expect(call.prompt).toContain('Steam:');
    expect(call.prompt).toContain('OUTPUT FORMAT (scorecard mode');
  });
});
