import { describe, expect, it } from 'vitest';
import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { formatFullBoardCompactText } from '../../src/swarm/engine/fullBoardContext.ts';
import { formatTightFullSlateDossier } from '../../src/swarm/engine/fullSlatePaging.ts';
import { adaptShadowSnapshot } from './adapter.ts';
import { buildSlateSection } from './prompts.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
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

const PARTIAL_EVENT_ID = 'mens-college-basketball-401917580';
const PARTIAL_DOSSIER = [
  '=== COMPACT SLATE ===',
  `event_id=${PARTIAL_EVENT_ID} | sport=basketball_ncaab | Away Team @ Home Team | rows=R1:SPR HOME -2.5(-110)`,
  '',
  '=== MATCHUP & ENVIRONMENTAL INTEL ===',
  `Matchup: Away Team @ Home Team [basketball_ncaab, ${PARTIAL_EVENT_ID}]`,
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  `[${PARTIAL_EVENT_ID}] Away Team @ Home Team: None reported`,
  '',
  `=== GAME DOSSIER: ${PARTIAL_EVENT_ID} ===`,
  'Fundamentals: Home (PP): W-L 2-3 | PF/PA 70.8/77.2 | Net Margin: -6.4 | L5: 2-3 | Away (WC): form unavailable (missing: provider_error) | H2H: unavailable (missing: provider_error)',
  'Market: ML PP(-150) | SPR PP -2.5(-110)',
].join('\n');

const OPTIONAL_FIELD_DOSSIER = [
  '=== COMPACT SLATE ===',
  `event_id=${PARTIAL_EVENT_ID} | sport=basketball_ncaab | Away Team @ Home Team | rows=R1:SPR HOME -2.5(-110)`,
  '',
  '=== MATCHUP & ENVIRONMENTAL INTEL ===',
  `Matchup: Away Team @ Home Team [basketball_ncaab, ${PARTIAL_EVENT_ID}]`,
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  `[${PARTIAL_EVENT_ID}] Away Team @ Home Team: None reported`,
  '',
  `=== GAME DOSSIER: ${PARTIAL_EVENT_ID} ===`,
  'Fundamentals: Home (PP): W-L 12-3 | Net Margin +8.4 | SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error) | Away (WC): W-L 9-5 | Net Margin -4.2 | SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error)',
  'Market: ML PP(-150) | SPR PP -2.5(-110)',
].join('\n');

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

  it('accepts a partial dossier with one real team side and surfaces the gap in built context', () => {
    const result = validateShadowSnapshotContext({
      data: PARTIAL_DOSSIER,
      eventIds: [PARTIAL_EVENT_ID],
    });
    expect(result).toMatchObject({ ok: true, reason: null, missingEventIds: [] });
    expect(result.dataGaps).toEqual([
      {
        eventId: PARTIAL_EVENT_ID,
        gaps: ['Away form: unavailable (provider_error)', 'H2H: unavailable (provider_error)'],
      },
    ]);

    const snapshot = adaptShadowSnapshot({
      request_body: { task: 'test', data: PARTIAL_DOSSIER },
    });
    const slate = buildSlateSection(snapshot);
    expect(slate.text).toContain('Away form: unavailable (provider_error)');

    const entries = parseSnapshotUnifiedDossier(PARTIAL_DOSSIER);
    expect(entries[0]?.gapNotes).toEqual([
      'Away form: unavailable (provider_error)',
      'H2H: unavailable (provider_error)',
    ]);
    const board = formatFullBoardCompactText(parseGameHeaders(PARTIAL_DOSSIER), entries);
    expect(board).toContain('Away form: unavailable (provider_error)');
    expect(board).toContain('H2H: unavailable (provider_error)');
  });

  it('accepts W-L and Net Margin when optional SOS/Adj Eff fields are unavailable and shows them as unknown', () => {
    const result = validateShadowSnapshotContext({
      data: OPTIONAL_FIELD_DOSSIER,
      eventIds: [PARTIAL_EVENT_ID],
    });
    expect(result).toMatchObject({ ok: true, reason: null, missingEventIds: [] });
    const expectedGaps = [
      'Home SOS: unknown (provider_error)',
      'Home Adj Eff: unknown (provider_error)',
      'Away SOS: unknown (provider_error)',
      'Away Adj Eff: unknown (provider_error)',
    ];
    expect(result.dataGaps).toEqual([{ eventId: PARTIAL_EVENT_ID, gaps: expectedGaps }]);

    const snapshot = adaptShadowSnapshot({
      request_body: { task: 'test', data: OPTIONAL_FIELD_DOSSIER },
    });
    const slate = buildSlateSection(snapshot);
    expect(slate.text).toContain('Snapshot Data Gaps:');
    expect(slate.text).toContain(`[${PARTIAL_EVENT_ID}] Home SOS: unknown (provider_error)`);
    expect(slate.text).toContain(`[${PARTIAL_EVENT_ID}] Away Adj Eff: unknown (provider_error)`);

    const entries = parseSnapshotUnifiedDossier(OPTIONAL_FIELD_DOSSIER);
    expect(entries[0]?.gapNotes).toEqual(expectedGaps);
    const board = formatFullBoardCompactText(parseGameHeaders(OPTIONAL_FIELD_DOSSIER), entries);
    expect(board).toContain('Home SOS: unknown (provider_error)');
    expect(board).toContain('Away Adj Eff: unknown (provider_error)');
  });

  it('rejects a dossier with truly missing fundamentals or no usable core fundamentals', () => {
    const missingFundamentals = OPTIONAL_FIELD_DOSSIER.replace(
      'Fundamentals: Home (PP): W-L 12-3 | Net Margin +8.4 | SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error) | Away (WC): W-L 9-5 | Net Margin -4.2 | SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error)',
      'Fundamentals: unavailable (missing: provider_error)',
    );
    expect(
      validateShadowSnapshotContext({ data: missingFundamentals, eventIds: [PARTIAL_EVENT_ID] }),
    ).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: [PARTIAL_EVENT_ID],
    });

    const optionalOnlyNoCore = OPTIONAL_FIELD_DOSSIER.replace(
      'Fundamentals: Home (PP): W-L 12-3 | Net Margin +8.4 | SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error) | Away (WC): W-L 9-5 | Net Margin -4.2 | SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error)',
      'Fundamentals: Home (PP): SOS: unavailable (missing: provider_error) | Adj Eff: unavailable (missing: provider_error) | Away (WC): form unavailable (missing: provider_error)',
    );
    expect(
      validateShadowSnapshotContext({ data: optionalOnlyNoCore, eventIds: [PARTIAL_EVENT_ID] }),
    ).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: [PARTIAL_EVENT_ID],
    });
  });

  it('still rejects an event with no market and no fundamentals', () => {
    const noBoth = [
      '=== COMPACT SLATE ===',
      `event_id=${PARTIAL_EVENT_ID} | sport=basketball_ncaab | Away Team @ Home Team | rows=R1:SPR HOME -2.5(-110)`,
      '',
      '=== MATCHUP & ENVIRONMENTAL INTEL ===',
      `Matchup: Away Team @ Home Team [basketball_ncaab, ${PARTIAL_EVENT_ID}]`,
      '',
      `=== GAME DOSSIER: ${PARTIAL_EVENT_ID} ===`,
      'Gaps: fundamentals, market',
    ].join('\n');
    expect(
      validateShadowSnapshotContext({ data: noBoth, eventIds: [PARTIAL_EVENT_ID] }),
    ).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: [PARTIAL_EVENT_ID],
    });

    const placeholderBoth = PARTIAL_DOSSIER.replace(
      'Fundamentals: Home (PP): W-L 2-3 | PF/PA 70.8/77.2 | Net Margin: -6.4 | L5: 2-3 | Away (WC): form unavailable (missing: provider_error) | H2H: unavailable (missing: provider_error)',
      'Fundamentals: Home (PP): unavailable (missing: provider_error) | Away (WC): unavailable (missing: provider_error) | H2H: unavailable (missing: provider_error)',
    ).replace('Market: ML PP(-150) | SPR PP -2.5(-110)', 'Market: unavailable (no market rows)');
    expect(
      validateShadowSnapshotContext({ data: placeholderBoth, eventIds: [PARTIAL_EVENT_ID] }),
    ).toMatchObject({
      ok: false,
      reason: 'missing_event_dossiers',
      missingEventIds: [PARTIAL_EVENT_ID],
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

describe('live no-injury snapshot dossier normalization', () => {
  const liveZeroDossier = [
    '=== COMPACT SLATE ===',
    'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | rows=R1:SPR CHA -2.5(-110)',
    '',
    '=== MATCHUP & ENVIRONMENTAL INTEL ===',
    'Matchup: LA Clippers @ Charlotte Hornets [basketball_nba, nba-1]',
    '',
    '=== CRITICAL INJURIES & SCRATCHES ===',
    '[nba-1] LA Clippers @ Charlotte Hornets: None reported | Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric',
    '',
    '=== GAME DOSSIER: nba-1 ===',
    'Fundamentals: Home (CHA): W-L 7-3 | PF/PA 110.0/104.0 | Net Margin: +6.0 | L5: 4-1',
    'Injuries: None reported | Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric',
    'Market: ML CHA(-150) | SPR CHA -2.5(-110)',
  ].join('\n');

  it('marks the parsed live snapshot as unknown and removes the available balance from prompts', () => {
    const entries = parseSnapshotUnifiedDossier(liveZeroDossier);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      eventId: 'nba-1',
      injuryStatus: 'unknown',
      injuryStatusReason: 'feed_reported_no_injuries',
    });
    expect(entries[0]!.injuries).toContain('Injury status: unknown');
    expect(entries[0]!.injuries).not.toContain('Health Balance: symmetric');

    const tight = formatTightFullSlateDossier(entries, 3000);
    expect(tight?.text).toContain('Injuries: Injury status: unknown (feed reported no injuries)');
    expect(tight?.text).not.toContain('Health Balance: symmetric');
    expect(tight?.text).not.toContain('Summary: 0O0Q');

    const snapshot = adaptShadowSnapshot({
      request_body: { task: 'test', data: liveZeroDossier },
    });
    const slate = buildSlateSection(snapshot);
    expect(slate.text).toContain('Injury status: unknown');
    expect(slate.text).not.toContain('Health Balance: symmetric');
  });

  it('keeps every named unknown-injury reason in the compact dossier line as short readable words', () => {
    const baseEntries = parseSnapshotUnifiedDossier(liveZeroDossier);
    const cases: Array<[string, string]> = [
      ['feed_reported_no_injuries', 'feed reported no injuries'],
      ['feed_reported_zero_injury_counts', 'feed reported zero injury counts'],
      ['feed_reported_no_injury_report', 'feed reported no injury report'],
      ['feed_reported_no_injury_rows', 'feed reported no injury rows'],
      ['empty_feed: injury feed returned no rows', 'empty feed'],
      ['missing_injury_data: no injury read carried for this game', 'missing injury data'],
    ];
    for (const [reason, readable] of cases) {
      const entry = {
        ...baseEntries[0]!,
        eventId: `nba-${reason.split(':')[0]}`,
        injuries: '',
        injuryStatusReason: reason,
      };
      const tight = formatTightFullSlateDossier([entry], 3000);
      expect(tight?.text).toContain(`Injuries: Injury status: unknown (${readable})`);
    }
  });
});
