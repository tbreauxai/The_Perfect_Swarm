import { describe, expect, it } from 'vitest';
import { buildMemoryConflictKey } from './conflictKey.ts';

describe('buildMemoryConflictKey', () => {
  it('does not let two different players share a key through the same lessonId', () => {
    const tatum = buildMemoryConflictKey({
      originApp: 'duelodds',
      playerName: 'Jayson Tatum',
      lessonId: 'lesson-1',
      marketFamily: 'prop',
    });
    const brown = buildMemoryConflictKey({
      originApp: 'duelodds',
      playerName: 'Jaylen Brown',
      lessonId: 'lesson-1',
      marketFamily: 'prop',
    });

    expect(tatum).not.toBe(brown);
    expect(tatum).toBe('duelodds|player:jayson_tatum|prop');
    expect(brown).toBe('duelodds|player:jaylen_brown|prop');
  });

  it('separates the same player by app and market family', () => {
    const duelOdds = buildMemoryConflictKey({ appId: 'duelodds', playerName: 'P1', market: 'points' });
    const otherApp = buildMemoryConflictKey({ appId: 'other', playerName: 'P1', market: 'points' });
    const rebounds = buildMemoryConflictKey({ appId: 'duelodds', playerName: 'P1', market: 'prop' });

    expect(duelOdds).not.toBe(otherApp);
    expect(duelOdds).not.toBe(rebounds);
  });

  it('falls back to the event when there is no player', () => {
    expect(buildMemoryConflictKey({ appId: 'duelodds', eventId: 'evt-9', market: 'h2h' })).toBe(
      'duelodds|event:evt-9|moneyline',
    );
  });

  it('keeps reading the old lessonId shape', () => {
    expect(buildMemoryConflictKey({ appId: 'duelodds', lessonId: 'lesson-1' })).toBe(
      'duelodds|legacy:lesson-1',
    );
  });
});
