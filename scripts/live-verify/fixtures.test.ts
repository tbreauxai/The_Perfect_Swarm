import { describe, expect, it } from 'vitest';
import {
  buildFixtureData,
  buildRunBody,
  FIXTURE_EXPECTATIONS,
  fixtureStats,
  utf8Bytes,
} from './fixtures.ts';

describe('live-verify fixed fixtures', () => {
  it('single fixture is 1 game / 7 rows / 660 data bytes', () => {
    const data = buildFixtureData('single');
    const body = buildRunBody('single');
    const events = body.eventIds as string[];
    const stats = fixtureStats(data, events.length);
    expect(stats).toMatchObject({
      bytes: 660,
      games: 1,
      rowMentions: 7,
      uniqueRows: 7,
      minRow: 1,
      maxRow: 7,
      events: 1,
    });
    expect(utf8Bytes(JSON.stringify(body))).toBe(1351);
    expect(FIXTURE_EXPECTATIONS.single).toMatchObject({
      events: 1,
      games: 1,
      rows: 7,
      dataBytes: 660,
      bodyBytes: 1351,
    });
    expect(body.domain).toBe('nba');
    expect(body.task).toContain('single game');
    expect(body.allowSameGame).toBe(false);
  });

  it('main fixture is 20 games / 131 rows / 8,096 data bytes', () => {
    const data = buildFixtureData('main');
    const body = buildRunBody('main');
    const events = body.eventIds as string[];
    const stats = fixtureStats(data, events.length);
    expect(stats).toMatchObject({
      bytes: 8096,
      games: 20,
      rowMentions: 131,
      uniqueRows: 131,
      minRow: 1,
      maxRow: 131,
      events: 20,
    });
    expect(utf8Bytes(JSON.stringify(body))).toBe(9364);
    expect(FIXTURE_EXPECTATIONS.main).toMatchObject({
      events: 20,
      games: 20,
      rows: 131,
      dataBytes: 8096,
      bodyBytes: 9364,
    });
    expect(body.domain).toBe('multi-sport');
    expect(body.domains).toEqual(['nba', 'ncaab', 'nfl', 'nhl']);
    expect(body.task).toContain('full 20-game slate');
  });

  it('fixture body uses the default roster and scorecard settings', () => {
    const body = buildRunBody('main');
    expect(body.scorecardMode).toBe(true);
    expect(body.allowParlay).toBe(true);
    expect(body.settings).toMatchObject({
      disableFallback: false,
      forceFullSwarm: true,
      enableDeepAnalysis: true,
    });
    const settings = body.settings as { agents: Array<{ id: string; provider: string }> };
    expect(settings.agents.map((agent) => `${agent.id}:${agent.provider}`)).toEqual([
      'a1:gemini',
      'a2:groq',
      'critic:openrouter',
      'manager:gemini',
    ]);
  });
});
