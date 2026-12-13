import { describe, expect, it, vi } from 'vitest';
import type { SeedManifest } from '../server/slimPayload.ts';
import { planTriage } from './triagePlanner.ts';
import { createToolRegistryForApp, getAppProfile } from '../appProfiles.ts';

/**
 * P0-G: triage reads lessons only through the tenant-scoped tool registry.
 * A profile without `tools.duelodds` does not hold `get_historical_lessons`,
 * so a generic app cannot read DuelOdds lessons.
 */
const manifest: SeedManifest = {
  manifest_version: 'v2-seed',
  candidate_id: 'cand-kc-bal-spread',
  game_id: 'game-kc-bal-2026',
  sport: 'americanfootball_nfl',
  market_type: 'spread',
  pricing: {
    selection: 'KC -3.5',
    book_odds: -110,
    fair_prob: 0.54,
    line: -3.5
  },
  flags: {
    is_dome: false,
    hours_to_kickoff: 4,
    has_active_injury_tags: true
  },
  available_tools: [
    'get_injury_and_roster_delta',
    'get_market_movement',
    'get_historical_lessons'
  ]
};

const SUPABASE_ENV = {
  SUPABASE_URL: 'https://mock.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key'
};

const LESSON_TEXT = 'MANDATORY: get_injury_and_roster_delta for NFL spreads';

function lessonsFetch() {
  return vi.fn(async (url: string) => {
    const parsed = new URL(String(url));
    if (parsed.searchParams.get('rule_type') === 'eq.routing_rule') {
      return new Response(
        JSON.stringify([
          {
            id: 'routing-1',
            rule_type: 'routing_rule',
            sport: 'americanfootball_nfl',
            market_type: 'spread',
            content: LESSON_TEXT,
            lesson: null,
            tags: []
          }
        ]),
        { status: 200 }
      );
    }
    return new Response('[]', { status: 200 });
  });
}

describe('triage planner tenant scope', () => {
  it('does not read lessons for an app without tools.duelodds', async () => {
    const fetchFn = lessonsFetch();

    const plan = await planTriage(manifest, {
      appId: 'ainvestor',
      env: SUPABASE_ENV,
      fetchFn: fetchFn as any
    });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(plan.historical_lessons).toEqual([]);
  });

  it('is fail-closed when no app or registry is named', async () => {
    const fetchFn = lessonsFetch();

    const plan = await planTriage(manifest, {
      env: SUPABASE_ENV,
      fetchFn: fetchFn as any
    });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(plan.historical_lessons).toEqual([]);
  });

  it('reads lessons for an app that allows the DuelOdds tools', async () => {
    const fetchFn = lessonsFetch();

    const plan = await planTriage(manifest, {
      appId: 'duelodds',
      env: SUPABASE_ENV,
      fetchFn: fetchFn as any
    });

    expect(fetchFn).toHaveBeenCalled();
    expect(plan.historical_lessons).toContain(LESSON_TEXT);
    expect(plan.tool_calls.map((c) => c.tool)).toContain('get_injury_and_roster_delta');
  });

  it('follows the caller registry, not the app id', async () => {
    const fetchFn = lessonsFetch();
    const narrowed = createToolRegistryForApp(getAppProfile('duelodds'), ['calculator']);

    const plan = await planTriage(manifest, {
      toolRegistry: narrowed,
      appId: 'duelodds',
      env: SUPABASE_ENV,
      fetchFn: fetchFn as any
    });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(plan.historical_lessons).toEqual([]);
  });
});
