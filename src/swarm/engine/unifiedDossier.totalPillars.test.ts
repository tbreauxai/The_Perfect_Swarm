import { describe, expect, it } from 'vitest';
import {
  evaluateQualitativePillars,
  fetchTwoHopSlateDossier,
  formatUnifiedPerGameDossier,
  HOP1_TOOL_BUDGET_SLACK_MS,
  HOP1_TOOL_EXECUTION_TIMEOUT_MS,
  weatherTotalVote,
} from './unifiedDossier.ts';
import { HOP1_RPC_RETRY_TIMEOUT_MS, HOP1_RPC_TIMEOUT_MS } from '../tools/duelodds/rpcClient.ts';
import { getRoleToolNames } from './seatToolLoop.ts';
import { GameQueryCache } from '../cache/gameQueryCache.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { SwarmTool } from '../tools/types.ts';

const entry = (extra: Record<string, unknown> = {}) =>
  ({
    eventId: 'americanfootball_nfl-test',
    matchup: 'Away Team @ Home Team',
    sport: 'americanfootball_nfl',
    fundamentals: '',
    injuries: '',
    market: '',
    hasDirectionalSteam: false,
    outCountDiff: 0,
    netMarginGap: 0,
    ...extra,
  }) as any;

const SEVERE_OUTDOOR_WEATHER =
  'Conditions: Rain | Temp: 25°F (-4°C) | Wind: 22 mph NW | Precip: 70%';
const ROOF_CLOSED_WEATHER =
  'Venue: Indoor / Dome (climate-controlled). Weather factors not applicable.';

function stubTool(name: string, summary: string): SwarmTool {
  return {
    name,
    description: `Stub ${name}`,
    parameters: { game_id: { type: 'string', description: 'Event ID', required: true } },
    execute: async () => ({ success: true, summary }),
  };
}

describe('total-side dossier pillars (P7)', () => {
  it('returns no total lean when the dossier says nothing about the total', () => {
    const out = evaluateQualitativePillars(entry());
    expect(out.totalLeanSide).toBeNull();
    expect(out.totalAlignedPillarCount).toBe(0);
  });

  it('reads an explicit total steam direction', () => {
    const out = evaluateQualitativePillars(
      entry({ market: 'Total Steam: TOWARD Over 224.5 | Books: 6' }),
    );
    expect(out.totalLeanSide).toBe('over');
    expect(out.totalAlignedPillarCount).toBeGreaterThanOrEqual(1);
  });

  it('leans under when a cluster of players is out', () => {
    const out = evaluateQualitativePillars(
      entry({ injuries: 'Health Balance: Home missing 2 starters | Summary: out' , outCountDiff: 3 }),
    );
    expect(out.totalLeanSide).toBe('under');
    expect(out.totalAlignedPillarCount).toBeGreaterThanOrEqual(1);
  });

  it('caps the aligned count at 4', () => {
    const out = evaluateQualitativePillars(
      entry({ market: 'Total Steam: TOWARD Under 210', outCountDiff: 4 }),
    );
    expect(out.totalLeanSide).toBe('under');
    expect(out.totalAlignedPillarCount).toBeLessThanOrEqual(4);
  });

  it('counts a severe outdoor weather line as an under pillar', () => {
    const out = evaluateQualitativePillars(entry({ weather: SEVERE_OUTDOOR_WEATHER }));
    expect(out.totalLeanSide).toBe('under');
    expect(out.totalAlignedPillarCount).toBe(1);
  });

  it('roof-closed stadium: the same conditions add no total pillar', () => {
    const out = evaluateQualitativePillars(entry({ weather: ROOF_CLOSED_WEATHER }));
    expect(out.totalLeanSide).toBeNull();
    expect(out.totalAlignedPillarCount).toBe(0);
  });

  it('roof-closed stadium: a sealed roof beats even a wet forecast inside the line', () => {
    // A dome short-circuit carries no wind, rain or temperature, so it can never vote under.
    expect(weatherTotalVote(ROOF_CLOSED_WEATHER)).toBeNull();
    expect(weatherTotalVote('Wind: 24 mph | Precip: 90% | Temp: 18°F')).toBe('under');
    expect(weatherTotalVote('Conditions: Clear | Temp: 72°F | Wind: 4 mph | Precip: 0%')).toBeNull();
  });

  it('prints the weather line into the dossier text', () => {
    const formatted = formatUnifiedPerGameDossier([
      entry({ eventId: 'nfl-401873078', weather: SEVERE_OUTDOOR_WEATHER }),
    ]);
    expect(formatted.text).toContain('Weather: Conditions: Rain');
  });
});

describe('Hop-1 RPC timeout budgets', () => {
  it('fits one RPC attempt plus its longer 57014 retry inside the Hop-1 tool budget with slack', () => {
    expect(HOP1_TOOL_EXECUTION_TIMEOUT_MS).toBeGreaterThanOrEqual(15000);
    expect(HOP1_RPC_TIMEOUT_MS).toBeGreaterThanOrEqual(15000);
    expect(HOP1_RPC_RETRY_TIMEOUT_MS).toBeGreaterThan(HOP1_RPC_TIMEOUT_MS);
    expect(HOP1_TOOL_BUDGET_SLACK_MS).toBeGreaterThan(0);
    expect(HOP1_TOOL_EXECUTION_TIMEOUT_MS).toBeGreaterThan(
      HOP1_RPC_TIMEOUT_MS + HOP1_RPC_RETRY_TIMEOUT_MS
    );
    expect(HOP1_TOOL_EXECUTION_TIMEOUT_MS).toBe(
      HOP1_RPC_TIMEOUT_MS + HOP1_RPC_RETRY_TIMEOUT_MS + HOP1_TOOL_BUDGET_SLACK_MS
    );
  });
});

describe('Hop 1 weather fetch scope (P7)', () => {
  it('fetches weather only for an outdoor game and keeps a roof-closed line out of the total count', async () => {
    const weatherCalls: string[] = [];
    const registry = new ToolRegistry([
      stubTool('get_matchup_fundamentals', 'Home (HOM): 5-2 | Net Margin: +4.0'),
      stubTool('get_injury_and_roster_delta', 'None'),
      stubTool('get_market_movement', 'Steam: neutral | Total: 45.5'),
      {
        name: 'get_environment_and_weather',
        description: 'Weather',
        parameters: { game_id: { type: 'string', description: 'Event ID', required: true } },
        execute: async ({ game_id }: any) => {
          weatherCalls.push(game_id);
          return {
            success: true,
            summary: game_id === 'nfl-401873077'
              ? `[ENVIRONMENT & WEATHER: ${game_id}]\n${ROOF_CLOSED_WEATHER}`
              : `[ENVIRONMENT & WEATHER: ${game_id}]\n${SEVERE_OUTDOOR_WEATHER}`,
          };
        },
      },
    ]);

    const headers = [
      { eventId: 'nba-401910032', sport: 'basketball_nba', away: 'Away A', home: 'Home A', options: [] },
      { eventId: 'nfl-401873077', sport: 'americanfootball_nfl', away: 'Away B', home: 'Home B', options: [] },
      { eventId: 'nfl-401873078', sport: 'americanfootball_nfl', away: 'Away C', home: 'Home C', options: [] },
    ];

    const dossier = await fetchTwoHopSlateDossier(
      headers as any,
      registry,
      new GameQueryCache(),
    );

    // Indoor league: never fetched. Both outdoor games are fetched, roofed or not.
    expect(weatherCalls.sort()).toEqual(['nfl-401873077', 'nfl-401873078']);

    const roofed = dossier.entries.find((e) => e.eventId === 'nfl-401873077')!;
    const openAir = dossier.entries.find((e) => e.eventId === 'nfl-401873078')!;
    expect(roofed.weather).toMatch(/Dome/);
    expect(evaluateQualitativePillars(roofed).totalLeanSide).toBeNull();
    expect(evaluateQualitativePillars(openAir).totalLeanSide).toBe('under');
  });
});

describe('proposer weather scope (P7)', () => {
  it('gives the general proposer and the critic the weather tool', () => {
    expect(getRoleToolNames('Analyst')).toContain('get_environment_and_weather');
    expect(getRoleToolNames('Risk Critic')).toContain('get_environment_and_weather');
  });

  it('keeps the tight-budget seats free of the extra schema', () => {
    expect(getRoleToolNames('Market & Steam Specialist')).not.toContain('get_environment_and_weather');
    expect(getRoleToolNames('Quant Specialist')).not.toContain('get_environment_and_weather');
  });
});
