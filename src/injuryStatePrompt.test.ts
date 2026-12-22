import { describe, expect, it, vi } from 'vitest';
import { GameQueryCache } from './swarm/cache/gameQueryCache.ts';
import { parseGameHeaders } from './swarm/context/gameHeaders.ts';
import { ToolRegistry } from './swarm/tools/registry.ts';
import { getInjuryAndRosterDeltaTool } from './swarm/tools/dueloddsRpcTools.ts';
import type { SwarmTool } from './swarm/tools/types.ts';
import { fetchTwoHopSlateDossier, formatUnifiedPerGameDossier } from './swarm/engine/unifiedDossier.ts';
import { normalizeInjurySummary } from './swarm/injuryState.ts';

const EVENT_ID = 'nba-401910029';
const SLATE = `event_id=${EVENT_ID} | sport=basketball_nba | Detroit Pistons @ Atlanta Hawks | commence=2026-11-22T23:00:00Z | options: R1 away Detroit Pistons ML (-118), R2 home Atlanta Hawks ML (+100)`;
const MOCK_ENV = {
  SUPABASE_URL: 'https://mock.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon-key',
};

function stubTool(name: string, summary: string): SwarmTool {
  return {
    name,
    description: name,
    parameters: { game_id: { type: 'string', description: 'Game ID', required: true } },
    execute: async () => ({ success: true, summary }),
  };
}

function makeFetch(payload: unknown, status: number) {
  return vi.fn(async (url: unknown) => {
    if (String(url).includes('get_injury_and_roster_delta_v1')) {
      return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status });
    }
    // Player-log enrichment must not turn this deterministic test into a real network call.
    return new Response('{}', { status: 200 });
  });
}

async function dossierPromptFor(payload: unknown, status: number): Promise<string> {
  const registry = new ToolRegistry([
    stubTool(
      'get_matchup_fundamentals',
      `[MATCHUP FUNDAMENTALS: ${EVENT_ID}]\nHome (ATL): W-L 20-10 | Net Margin +4.0 | Away (DET): W-L 15-15 | Net Margin -1.0`,
    ),
    getInjuryAndRosterDeltaTool,
    stubTool('get_market_movement', 'Steam: neutral | Divergence: single_book'),
  ]);
  const headers = parseGameHeaders(SLATE);
  const dossier = await fetchTwoHopSlateDossier(headers, registry, new GameQueryCache(), undefined, {
    env: MOCK_ENV,
    fetchFn: makeFetch(payload, status) as unknown as typeof fetch,
  });
  return formatUnifiedPerGameDossier(dossier.entries).text;
}

describe('normalizeInjurySummary no-real-row live snapshot shapes', () => {
  it('turns the exact live None reported composite into unknown with a named reason', () => {
    const live =
      'Injuries: None reported | Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric';
    const normalized = normalizeInjurySummary(live);
    expect(normalized.state).toBe('unknown');
    expect(normalized.reason).toBe('feed_reported_no_injuries');
    expect(normalized.text).toContain('Injury status: unknown');
    expect(normalized.text).toContain('reason: feed_reported_no_injuries');
    expect(normalized.text).not.toContain('Health Balance: symmetric');
    expect(normalized.text).not.toContain('Summary:');
  });

  it('turns a zero-out summary with no None reported marker into unknown with a named reason', () => {
    for (const summary of [
      'Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric',
      'Summary: 0O0Q vs 0O0Q | Health Balance: symmetric',
      'Health Balance: symmetric',
      'Summary:',
    ]) {
      const normalized = normalizeInjurySummary(summary);
      expect(normalized.state).toBe('unknown');
      expect(normalized.reason).toBeTruthy();
      expect(normalized.text).toContain('Injury status: unknown');
      expect(normalized.text).toContain(`reason: ${normalized.reason}`);
      expect(normalized.text).not.toContain('Health Balance: symmetric');
    }
  });

  it('keeps a genuine report listing injured players available with the full list', () => {
    const genuine =
      'Injuries: Duke: J. Smith (questionable, ankle) | GT: M. Jones (out, knee) | Summary: Duke (0 OUT, 1 Q) vs Georgia Tech (1 OUT, 0 Q) | Health Balance: uncertain_questionable';
    const normalized = normalizeInjurySummary(genuine);
    expect(normalized.state).toBe('available');
    expect(normalized.text).toBe(genuine);
    expect(normalized.text).toContain('J. Smith (questionable, ankle)');
    expect(normalized.text).toContain('M. Jones (out, knee)');
    expect(normalized.text).toContain('Summary: Duke (0 OUT, 1 Q) vs Georgia Tech (1 OUT, 0 Q)');
  });
});

describe('injury read state reaches the seat prompt', () => {
  it('feed error: prompt says injury status is unknown with feed_error reason, never healthy', async () => {
    const prompt = await dossierPromptFor('feed unavailable', 503);

    expect(prompt).toContain(`=== GAME DOSSIER: ${EVENT_ID} ===`);
    expect(prompt).toContain('Injuries: Injury status: unknown');
    expect(prompt).toMatch(/Injuries: .*reason:\s*feed_error/i);
    expect(prompt).toContain('do not treat as healthy');
    expect(prompt).not.toContain('Injuries: None');
    expect(prompt).not.toMatch(/Health Balance:\s*(?:symmetric|home_advantage|away_advantage)/i);
    expect(prompt).not.toMatch(/No injuries reported/i);
  });

  it('empty response: prompt says injury status is unknown with empty_feed reason and unavailable balance', async () => {
    const prompt = await dossierPromptFor([], 200);

    expect(prompt).toContain('Injuries: Injury status: unknown');
    expect(prompt).toMatch(/reason:\s*empty_feed/i);
    expect(prompt).toContain('Health Balance: unavailable');
    expect(prompt).toContain('do not treat as healthy');
    expect(prompt).not.toContain('Injuries: None');
    expect(prompt).not.toMatch(/Health Balance:\s*symmetric/i);
  });

  it('present injuries: full injury payload reaches the prompt untrimmed with real health balance', async () => {
    const homePlayers = [
      'Trae Young',
      'Jalen Johnson',
      'Bogdan Bogdanovic',
      'DeAndre Hunter',
      'Clint Capela',
      'Onyeka Okongwu',
      'Dyson Daniels',
    ];
    const awayPlayers = [
      'Cade Cunningham',
      'Jaden Ivey',
      'Tobias Harris',
      'Ausar Thompson',
      'Jalen Duren',
      'Isaiah Stewart',
    ];
    const payload = {
      game_id: EVENT_ID,
      home_team: 'Atlanta Hawks',
      away_team: 'Detroit Pistons',
      source: 'espn',
      injuries: [
        ...homePlayers.map((player_name) => ({
          team_name: 'Atlanta Hawks',
          team_abbr: 'ATL',
          player_name,
          status: 'OUT',
        })),
        ...awayPlayers.map((player_name) => ({
          team_name: 'Detroit Pistons',
          team_abbr: 'DET',
          player_name,
          status: 'OUT',
        })),
      ],
    };
    const prompt = await dossierPromptFor(payload, 200);

    expect(prompt).toContain('Injuries:');
    expect(prompt).toContain('Health Balance:');
    expect(prompt).not.toContain('Injury status: unknown');
    expect(prompt).not.toContain('do not treat as healthy');
    for (const name of [...homePlayers, ...awayPlayers]) {
      expect(prompt).toContain(name);
    }
    // No fifth-player cap or ellipsis trimming: both full rosters are present.
    expect(prompt).toContain('Dyson Daniels');
    expect(prompt).toContain('Isaiah Stewart');
    expect(prompt).not.toContain('…');
  });
});
