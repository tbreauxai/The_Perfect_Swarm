/**
 * Fixed live-verification fixtures (same shapes as the manual TPS live passes):
 *   single: 1 game / 7 rows / 660 data bytes
 *   main:   20 games / 131 rows / 8,096 data bytes
 */

export type FixtureKind = 'single' | 'main';

export interface FixtureEvent {
  id: string;
  sport: string;
  away: string;
  home: string;
}

export const FIXTURE_EVENTS: readonly FixtureEvent[] = [
  { id: 'nba-401910118', sport: 'basketball_nba', away: 'LA Clippers', home: 'Charlotte Hornets' },
  { id: 'nba-401910121', sport: 'basketball_nba', away: 'Cleveland Cavaliers', home: 'Orlando Magic' },
  { id: 'nba-401910120', sport: 'basketball_nba', away: 'Golden State Warriors', home: 'Indiana Pacers' },
  { id: 'nba-401910123', sport: 'basketball_nba', away: 'San Antonio Spurs', home: 'Toronto Raptors' },
  { id: 'nba-401910125', sport: 'basketball_nba', away: 'Miami Heat', home: 'Memphis Grizzlies' },
  { id: 'nba-401910126', sport: 'basketball_nba', away: 'New York Knicks', home: 'New Orleans Pelicans' },
  { id: 'nba-401910129', sport: 'basketball_nba', away: 'Los Angeles Lakers', home: 'Minnesota Timberwolves' },
  { id: 'nba-401910117', sport: 'basketball_nba', away: 'Washington Wizards', home: 'Boston Celtics' },
  { id: 'mens-college-basketball-401921069', sport: 'basketball_ncaab', away: 'San Francisco Dons', home: 'Texas State Bobcats' },
  { id: 'mens-college-basketball-401906766', sport: 'basketball_ncaab', away: 'Alabama Crimson Tide', home: 'South Florida Bulls' },
  { id: 'mens-college-basketball-401911267', sport: 'basketball_ncaab', away: 'UAlbany Great Danes', home: 'St. Bonaventure Bonnies' },
  { id: 'mens-college-basketball-401911947', sport: 'basketball_ncaab', away: 'Old Dominion Monarchs', home: 'Marshall Thundering Herd' },
  { id: 'mens-college-basketball-401928816', sport: 'basketball_ncaab', away: 'Oakland Golden Grizzlies', home: 'Toledo Rockets' },
  { id: 'mens-college-basketball-401920199', sport: 'basketball_ncaab', away: 'Maryland Eastern Shore Hawks', home: "Saint Joseph's Hawks" },
  { id: 'mens-college-basketball-401922236', sport: 'basketball_ncaab', away: 'UNC Asheville Bulldogs', home: 'Queens University Royals' },
  { id: 'mens-college-basketball-401925834', sport: 'basketball_ncaab', away: 'Winthrop Eagles', home: 'North Texas Mean Green' },
  { id: 'nfl-401910001', sport: 'americanfootball_nfl', away: 'Kansas City Chiefs', home: 'Buffalo Bills' },
  { id: 'nfl-401910002', sport: 'americanfootball_nfl', away: 'Dallas Cowboys', home: 'Philadelphia Eagles' },
  { id: 'nhl-401892942', sport: 'icehockey_nhl', away: 'New York Rangers', home: 'Philadelphia Flyers' },
  { id: 'nhl-401892943', sport: 'icehockey_nhl', away: 'New York Islanders', home: 'Colorado Avalanche' },
];

export const DEFAULT_AGENTS = [
  { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
  { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
  { id: 'manager', role: 'GodView Compiler', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
] as const;

export const FIXTURE_EXPECTATIONS: Record<
  FixtureKind,
  { events: number; games: number; rows: number; dataBytes: number; bodyBytes: number }
> = {
  single: { events: 1, games: 1, rows: 7, dataBytes: 660, bodyBytes: 1351 },
  main: { events: 20, games: 20, rows: 131, dataBytes: 8096, bodyBytes: 9364 },
};

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function abbrev(name: string): string {
  return (
    name
      .split(/\s+/)
      .map((word) => word.replace(/[^A-Za-z]/g, '')[0] || '')
      .join('')
      .toUpperCase()
      .slice(0, 3) || name.slice(0, 3).toUpperCase()
  );
}

export function buildFixture(events: readonly FixtureEvent[] = FIXTURE_EVENTS): string {
  const lines = ['=== COMPACT SLATE ==='];
  const intelLines = ['=== MATCHUP & ENVIRONMENTAL INTEL ==='];
  const injuryLines = ['=== CRITICAL INJURIES & SCRATCHES ==='];
  let nextRow = 1;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const home = abbrev(event.home);
    const away = abbrev(event.away);
    const rowCount = i < 11 ? 7 : 6;
    const rows: string[] = [];
    const spread = (-2.5 - (i % 5)).toFixed(1);
    const isNfl = event.sport === 'americanfootball_nfl';
    const isNhl = event.sport === 'icehockey_nhl';
    const total = isNhl ? 5.5 + (i % 2) : 137.5 + (i % 30);
    const mlHome = -150 - (i % 40);
    const mlAway = 130 + (i % 30);
    const marketDefs = [
      { tag: 'SPR', text: `${home} ${spread}(-110)` },
      { tag: 'SPR', text: `${away} +${Math.abs(Number(spread)).toFixed(1)}(-110)` },
      { tag: 'ML', text: `${home}(${mlHome})` },
      { tag: 'ML', text: `${away}(+${mlAway})` },
      { tag: 'TOT', text: `O ${total}(-110)` },
      { tag: 'TOT', text: `U ${total}(-110)` },
      isNfl
        ? { tag: 'PASS YDS', text: `${home} QB O 250.5(-115)` }
        : isNhl
          ? { tag: 'SOG', text: `${home} O 29.5(-115)` }
          : { tag: 'PTS', text: `${home} Star O 20.5(-115)` },
    ];
    for (let k = 0; k < rowCount; k += 1) {
      const def = marketDefs[k]!;
      rows.push(`R${nextRow++}:${def.tag} ${def.text}`);
    }
    lines.push(
      `event_id=${event.id} | sport=${event.sport} | ${event.away} @ ${event.home} | sp ${spread} | ml ${mlHome}/+${mlAway} | tot ${total} | rows=${rows.join(',')}`
    );
    intelLines.push(`Matchup: ${away} @ ${home}. ${home} 7-3 L10; ${away} 4-6 L10.`);
    injuryLines.push(
      `${home} 0 OUT 1 Q vs ${away} 1 OUT 1 Q | Health Balance: ${i % 3 === 0 ? 'uncertain_questionable' : 'home_advantage'}`
    );
  }
  const lessons = [
    '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===',
    '* Avoid stale prices on back-to-backs; confirm the current line before betting.',
    '* Do not parlay correlated same-game legs unless allowed.',
  ];
  return [lines.join('\n'), intelLines.join('\n'), injuryLines.join('\n'), lessons.join('\n')].join('\n\n');
}

export function fixtureEvents(kind: FixtureKind): readonly FixtureEvent[] {
  return kind === 'single' ? FIXTURE_EVENTS.slice(0, 1) : FIXTURE_EVENTS;
}

export function fixtureStats(data: string, eventCount: number): {
  bytes: number;
  games: number;
  rowMentions: number;
  uniqueRows: number;
  minRow: number;
  maxRow: number;
  events: number;
} {
  const games = data.split(/\r?\n/).filter((line) => line.startsWith('event_id='));
  const rowIds = [...data.matchAll(/\bR(\d+):/g)].map((match) => Number(match[1]));
  const unique = new Set(rowIds);
  return {
    bytes: utf8Bytes(data),
    games: games.length,
    rowMentions: rowIds.length,
    uniqueRows: unique.size,
    minRow: Math.min(...unique),
    maxRow: Math.max(...unique),
    events: eventCount,
  };
}

export function buildFixtureData(kind: FixtureKind): string {
  return buildFixture(fixtureEvents(kind));
}

export function buildRunBody(kind: FixtureKind): Record<string, unknown> {
  const events = fixtureEvents(kind);
  const data = buildFixture(events);
  const domains = [
    ...new Set(
      events.map((event) =>
        event.sport === 'basketball_nba'
          ? 'nba'
          : event.sport === 'basketball_ncaab'
            ? 'ncaab'
            : event.sport === 'americanfootball_nfl'
              ? 'nfl'
              : 'nhl'
      )
    ),
  ];
  return {
    task:
      events.length === 1
        ? 'Analyze this single game and build the best 2-leg parlay using only the slate rows.'
        : "Analyze today's full 20-game slate and build the best 2-leg parlay using only the slate rows.",
    eventIds: events.map((event) => event.id),
    data,
    scorecardMode: true,
    allowParlay: true,
    allowSameGame: false,
    domain: events.length === 1 ? domains[0] : 'multi-sport',
    ...(events.length > 1 ? { domains } : {}),
    settings: {
      agents: DEFAULT_AGENTS.map((agent) => ({ ...agent })),
      disableFallback: false,
      forceFullSwarm: true,
      enableDeepAnalysis: true,
    },
  };
}
