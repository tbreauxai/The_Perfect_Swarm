import { querySupabase, type SupabaseConfig } from './supabase.ts';
import type { MorningNotRetriedGame, SlateGame } from './types.ts';

export interface SavedBoardResumeResult {
  boardGames: SlateGame[];
  resumeEntries: Array<{ game: SlateGame; isReplace: boolean }>;
  excludedGames: Array<{ game: SlateGame; reason: 'already_judged_today' | 'no_price' }>;
  notRetried: MorningNotRetriedGame[];
}

function hasPostedPrice(game: SlateGame): boolean {
  const o = game.oddsSnapshot;
  if (!o) return false;
  return o.spread != null || o.overUnder != null || o.homeMoneyLine != null || o.awayMoneyLine != null;
}

function numericOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function latestMarketQuote(
  items: any[],
  market: string,
  selection: string
): { price: number | null; line: number | null } | null {
  const candidates = items
    .filter((item) => item && item.market === market && item.selection === selection)
    .map((item, index) => {
      const quote = item.current_quote && typeof item.current_quote === 'object' ? item.current_quote : null;
      const price = numericOrNull(quote?.american_price ?? item.american_price);
      const line = numericOrNull(quote?.line ?? item.line);
      const snapshotMs = Date.parse(String(item.snapshot_at || quote?.as_of || ''));
      return { price, line, index, ts: Number.isFinite(snapshotMs) ? snapshotMs : -1, hasCurrent: Boolean(quote) };
    })
    .filter((c) => c.price != null || c.line != null);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.hasCurrent !== b.hasCurrent) return a.hasCurrent ? -1 : 1;
    if (a.ts !== b.ts) return b.ts - a.ts;
    return b.index - a.index;
  });
  return { price: candidates[0]!.price, line: candidates[0]!.line };
}

/** Maps one saved game_board_v2 row back to the morning SlateGame shape without a board pull. */
export function mapSavedBoardRowToSlateGame(row: any): SlateGame | null {
  if (!row || typeof row !== 'object' || !row.event_id) return null;
  const sections = row.sections && typeof row.sections === 'object' ? row.sections : {};
  const gameItem = Array.isArray(sections?.game?.items) ? sections.game.items[0] : null;
  const oddsItems = Array.isArray(sections?.odds?.items) ? sections.odds.items : [];
  const homeMl = latestMarketQuote(oddsItems, 'h2h', 'home');
  const awayMl = latestMarketQuote(oddsItems, 'h2h', 'away');
  const spreadHome = latestMarketQuote(oddsItems, 'spreads', 'home') || latestMarketQuote(oddsItems, 'spread', 'home');
  const totalOver = latestMarketQuote(oddsItems, 'totals', 'over') || latestMarketQuote(oddsItems, 'total', 'over');
  const oddsSnapshot = {
    provider: 'fanduel',
    details: null as string | null,
    overUnder: totalOver?.line ?? null,
    spread: spreadHome?.line ?? null,
    awayMoneyLine: awayMl?.price ?? null,
    homeMoneyLine: homeMl?.price ?? null
  };
  const hasAnyOdds =
    oddsSnapshot.overUnder != null ||
    oddsSnapshot.spread != null ||
    oddsSnapshot.homeMoneyLine != null ||
    oddsSnapshot.awayMoneyLine != null;
  const weatherItem = Array.isArray(sections?.weather?.items) ? sections.weather.items[0] : null;
  return {
    eventId: String(row.event_id),
    sport: String(row.sport || gameItem?.sport || ''),
    league: String(gameItem?.league || row.sport || ''),
    homeTeam: String(row.home_team || gameItem?.home_team || ''),
    awayTeam: String(row.away_team || gameItem?.away_team || ''),
    commenceTime: String(row.commence_time || gameItem?.commence_time || ''),
    gameDate: String(row.game_date || gameItem?.game_date || ''),
    weatherSnapshot: weatherItem && typeof weatherItem === 'object' ? weatherItem : null,
    oddsSnapshot: hasAnyOdds ? oddsSnapshot : null,
    rawEvent: row
  };
}

function isResumableRow(row: any): boolean {
  if (!row) return false;
  if (row.status === 'judge_failed') return true;
  const betaStatus = row.model_snapshot?.per_game_beta?.status;
  return betaStatus === 'not_run' || betaStatus === 'failed';
}

/** True when the saved row already carries a finished judgment (not a failed/not-run placeholder). */
function isFinishedJudgmentRow(row: any): boolean {
  if (!row) return false;
  const betaStatus = row.model_snapshot?.per_game_beta?.status;
  if (betaStatus === 'finished') return true;
  if (betaStatus === 'not_run' || betaStatus === 'failed') return false;
  return row.status === 'judged' || row.status === 'final' || row.status === 'finished';
}

function normalizeEventIds(eventIds: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of eventIds) {
    const id = String(raw || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Resume mode reads the saved board for the date.
 * - No eventIds: selects priced games whose saved judgment row is not-run or failed.
 * - With eventIds: selects only those saved-board games unless missing, unpriced, or already finished;
 *   skipped targets are returned in notRetried with a reason.
 * No ESPN board pull and no odds pull happens here.
 */
export async function loadSavedBoardResumeGames(
  cfg: SupabaseConfig,
  gameDate: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  eventIds?: string[]
): Promise<SavedBoardResumeResult> {
  const boardRows = await querySupabase(
    cfg,
    `game_board_v2?game_date=eq.${encodeURIComponent(gameDate)}&select=event_id,game_date,sport,home_team,away_team,commence_time,sections&order=event_id.asc`,
    { method: 'GET', headers: { Prefer: 'return=representation' } },
    fetchFn,
    signal
  );
  const judgmentRows = await querySupabase(
    cfg,
    `game_judgments?game_date=eq.${encodeURIComponent(gameDate)}&select=event_id,status,judge_source,model_snapshot`,
    { method: 'GET', headers: { Prefer: 'return=representation' } },
    fetchFn,
    signal
  );
  const rowsByEvent = new Map<string, any>();
  for (const row of Array.isArray(judgmentRows) ? judgmentRows : []) {
    if (row?.event_id) rowsByEvent.set(String(row.event_id), row);
  }

  const boardGames: SlateGame[] = [];
  const gamesByEvent = new Map<string, SlateGame>();
  for (const rawBoardRow of Array.isArray(boardRows) ? boardRows : []) {
    const game = mapSavedBoardRowToSlateGame(rawBoardRow);
    if (!game) continue;
    boardGames.push(game);
    gamesByEvent.set(game.eventId, game);
  }

  const resumeEntries: Array<{ game: SlateGame; isReplace: boolean }> = [];
  const excludedGames: Array<{ game: SlateGame; reason: 'already_judged_today' | 'no_price' }> = [];
  const notRetried: MorningNotRetriedGame[] = [];

  if (Array.isArray(eventIds)) {
    for (const eventId of normalizeEventIds(eventIds)) {
      const game = gamesByEvent.get(eventId);
      if (!game) {
        notRetried.push({ eventId, reason: 'not_on_saved_board' });
        continue;
      }
      const existing = rowsByEvent.get(eventId);
      if (isFinishedJudgmentRow(existing)) {
        notRetried.push({ eventId, reason: 'already_finished' });
        continue;
      }
      if (!hasPostedPrice(game)) {
        notRetried.push({ eventId, reason: 'no_price' });
        continue;
      }
      resumeEntries.push({ game, isReplace: Boolean(existing) });
    }
    return { boardGames, resumeEntries, excludedGames, notRetried };
  }

  for (const game of boardGames) {
    if (!hasPostedPrice(game)) {
      excludedGames.push({ game, reason: 'no_price' });
      continue;
    }
    const existing = rowsByEvent.get(game.eventId);
    if (!isResumableRow(existing)) {
      excludedGames.push({ game, reason: 'already_judged_today' });
      continue;
    }
    resumeEntries.push({ game, isReplace: true });
  }
  return { boardGames, resumeEntries, excludedGames, notRetried };
}
