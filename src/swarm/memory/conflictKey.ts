/**
 * Wave 3: player-scoped memory conflict key.
 *
 * The old contrastive-memory merge keyed on `lessonId` alone. Two different players
 * with the same lesson shape then collapsed into one entry, so one player's loss
 * could hide the other's lesson. The key is now app + player (or event) + market
 * family. Payloads without a player or event still read the old `lessonId` key, so
 * stored entries written before this wave keep merging exactly as before.
 */

const normalize = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');

export function normalizeMarketFamily(value: unknown): string {
  const text = normalize(value);
  if (!text) return 'any';
  if (/moneyline|money_line|^ml$|^h2h$/.test(text)) return 'moneyline';
  if (/spread|handicap|run_?line|puck_?line/.test(text)) return 'spread';
  if (/total|totals|over_?under|o\/u/.test(text)) return 'total';
  if (/prop|player_/.test(text)) return 'prop';
  return text;
}

export function buildMemoryConflictKey(
  payload: Record<string, any> | null | undefined,
  fallbackAppId?: string,
): string {
  const p = payload || {};
  const app = normalize(p.originApp ?? p.origin_app ?? p.appId ?? p.app_id ?? fallbackAppId ?? 'shared');
  const player = normalize(
    p.playerName ?? p.player_name ?? p.player ?? p.propPlayer ?? p.prop_player,
  );
  const event = normalize(
    p.eventId ?? p.event_id ?? p.gameId ?? p.game_id ?? p.matchupId ?? p.matchup_id,
  );
  const family = normalizeMarketFamily(
    p.marketFamily ?? p.market_family ?? p.market ?? p.marketType ?? p.market_type ?? p.statType ?? p.stat_type,
  );
  if (player) return `${app}|player:${player}|${family}`;
  if (event) return `${app}|event:${event}|${family}`;
  // Backward-compatible read: the old key was the app plus the bare lesson id.
  const legacy = p.lessonId ?? p.lesson_id ?? p.id;
  return legacy ? `${app}|legacy:${normalize(legacy)}` : '';
}
