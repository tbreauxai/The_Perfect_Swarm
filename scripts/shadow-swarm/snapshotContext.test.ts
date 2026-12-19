import { describe, expect, it } from 'vitest';
import { validateShadowSnapshotContext } from './snapshotContext.ts';

const COMPACT = [
  '=== COMPACT SLATE ===',
  'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | rows=R1:SPR CHA -2.5(-110)',
  'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | rows=R4:SPR BUF -1.5(-110)',
].join('\n');

const NORMAL_CONTEXT = [
  COMPACT,
  '',
  '=== MATCHUP & ENVIRONMENTAL INTEL ===',
  'Matchup: LA Clippers @ Charlotte Hornets [basketball_nba, nba-1]',
  'Home (CHA): W-L 7-3 | PF/PA 110.0/104.0 | Net Margin: +6.0 | L5: 4-1',
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  '[nba-1] LA Clippers @ Charlotte Hornets: CHA: LaMelo Ball (probable, ankle) | LAC: None reported',
].join('\n');

const COMPLETE_DOSSIERS = [
  COMPACT,
  '',
  '=== MATCHUP & ENVIRONMENTAL INTEL ===',
  'Matchup: LA Clippers @ Charlotte Hornets [basketball_nba, nba-1]',
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  '[nba-1] LA Clippers @ Charlotte Hornets: CHA: None reported | LAC: None reported',
  '',
  '=== GAME DOSSIER: nba-1 ===',
  'Fundamentals: Home (CHA): W-L 7-3 | PF/PA 110.0/104.0 | Net Margin: +6.0 | L5: 4-1',
  'Market: ML CHA(-150) | SPR CHA -2.5(-110)',
  '',
  '=== GAME DOSSIER: nfl-1 ===',
  'Fundamentals: Home (BUF): W-L 8-2 | PF/PA 27.0/19.0 | Net Margin: +8.0 | L5: 4-1',
  'Market: ML KC(+100) | SPR KC +1.5(-110)',
].join('\n');

const EVENT_IDS = ['nba-1', 'nfl-1'];

describe('validateShadowSnapshotContext', () => {
  it('rejects a compact-slate-only snapshot', () => {
    const result = validateShadowSnapshotContext({ data: COMPACT, eventIds: EVENT_IDS });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('compact_slate_only');
    expect(result.contextSections).toEqual([]);
  });

  it('accepts normal full-board context sections without per-event dossiers', () => {
    const result = validateShadowSnapshotContext({ data: NORMAL_CONTEXT, eventIds: EVENT_IDS });
    expect(result.ok).toBe(true);
    expect(result.contextSections).toEqual([
      'MATCHUP & ENVIRONMENTAL INTEL',
      'CRITICAL INJURIES & SCRATCHES',
    ]);
  });

  it('requires a complete Fundamentals and Market dossier for every event when dossiers exist', () => {
    const complete = validateShadowSnapshotContext({
      data: COMPLETE_DOSSIERS,
      eventIds: EVENT_IDS,
    });
    expect(complete.ok).toBe(true);
    expect(complete.dossierEventIds).toEqual(['nba-1', 'nfl-1']);

    const missingEvent = validateShadowSnapshotContext({
      data: COMPLETE_DOSSIERS.replace('=== GAME DOSSIER: nfl-1 ===', '=== NOTES: nfl-1 ==='),
      eventIds: EVENT_IDS,
    });
    expect(missingEvent).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: ['nfl-1'],
    });

    const placeholderMarket = validateShadowSnapshotContext({
      data: COMPLETE_DOSSIERS.replace(
        'Market: ML KC(+100) | SPR KC +1.5(-110)',
        'Market: unavailable (no FanDuel market rows)',
      ),
      eventIds: EVENT_IDS,
    });
    expect(placeholderMarket).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: ['nfl-1'],
    });

    const gapped = validateShadowSnapshotContext({
      data: `${COMPLETE_DOSSIERS}\nGaps: fundamentals, market`,
      eventIds: EVENT_IDS,
    });
    expect(gapped).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: ['nfl-1'],
    });
  });

  it('rejects context section headers with no content', () => {
    const result = validateShadowSnapshotContext({
      data: `${COMPACT}\n\n=== MATCHUP & ENVIRONMENTAL INTEL ===\n\n=== CRITICAL INJURIES & SCRATCHES ===\n`,
      eventIds: EVENT_IDS,
    });
    expect(result).toMatchObject({ ok: false, reason: 'empty_context_sections' });
  });
});
