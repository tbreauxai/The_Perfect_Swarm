import type { EspnLeagueConfig, SlateGame } from './types.ts';

export const ESPN_LEAGUES: readonly EspnLeagueConfig[] = [
  { sport: 'football', league: 'nfl', sportKey: 'americanfootball_nfl' },
  { sport: 'basketball', league: 'nba', sportKey: 'basketball_nba' },
  { sport: 'baseball', league: 'mlb', sportKey: 'baseball_mlb' },
  { sport: 'hockey', league: 'nhl', sportKey: 'icehockey_nhl' },
  { sport: 'basketball', league: 'wnba', sportKey: 'basketball_wnba' },
  { sport: 'football', league: 'college-football', sportKey: 'americanfootball_ncaaf' },
  { sport: 'basketball', league: 'mens-college-basketball', sportKey: 'basketball_ncaab' }
] as const;

/** From this America/Chicago hour on, the default slate is the NEXT day (the 10 PM CT morning cron judges tomorrow). */
export const NEXT_DAY_SLATE_HOUR_CT = 22;

/**
 * Returns the slate date as YYYY-MM-DD in America/Chicago: today, or tomorrow from 10 PM CT on.
 */
export function getDefaultSlateDate(now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(now);
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
    const day = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
    if (get('hour') >= NEXT_DAY_SLATE_HOUR_CT) day.setUTCDate(day.getUTCDate() + 1);
    return day.toISOString().slice(0, 10);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * Normalizes input date string into YYYY-MM-DD and ESPN YYYYMMDD string.
 */
export function sanitizeDateStrings(dateInput?: string): { gameDate: string; espnDate: string } {
  const raw = dateInput?.trim() || getDefaultSlateDate();
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 8) {
    const yyyy = digits.slice(0, 4);
    const mm = digits.slice(4, 6);
    const dd = digits.slice(6, 8);
    return {
      gameDate: `${yyyy}-${mm}-${dd}`,
      espnDate: digits
    };
  }
  const parts = raw.split('-');
  const [yearPart, monthPart, dayPart] = parts;
  if (parts.length === 3 && yearPart !== undefined && monthPart !== undefined && dayPart !== undefined && yearPart.length === 4) {
    return {
      gameDate: raw,
      espnDate: `${yearPart}${monthPart.padStart(2, '0')}${dayPart.padStart(2, '0')}`
    };
  }
  const fallback = getDefaultSlateDate();
  return {
    gameDate: fallback,
    espnDate: fallback.replace(/-/g, '')
  };
}

/**
 * Fetches games for a single league from the ESPN scoreboard API.
 */
export async function fetchLeagueScoreboard(
  cfg: EspnLeagueConfig,
  espnDate: string,
  gameDate: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<SlateGame[]> {
  const url = `https://site.api.espn.com/apis/site/v2/sports/${cfg.sport}/${cfg.league}/scoreboard?dates=${espnDate}`;
  try {
    const res = await fetchFn(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ThePerfectSwarm/1.0',
        Accept: 'application/json'
      },
      ...(signal ? { signal } : {})
    });

    if (!res.ok) {
      return [];
    }

    const data: any = await res.json();
    const events: any[] = Array.isArray(data?.events) ? data.events : [];
    const games: SlateGame[] = [];

    for (const evt of events) {
      if (!evt?.id) continue;
      const competition = evt.competitions?.[0];
      if (!competition) continue;

      const competitors: any[] = competition.competitors || [];
      const homeComp = competitors.find((c: any) => c.homeAway === 'home');
      const awayComp = competitors.find((c: any) => c.homeAway === 'away');

      if (!homeComp || !awayComp) continue;

      const homeTeam = homeComp.team?.displayName || homeComp.team?.name || '';
      const awayTeam = awayComp.team?.displayName || awayComp.team?.name || '';

      if (!homeTeam || !awayTeam) continue;

      const commenceTime = evt.date || competition.date || new Date().toISOString();
      const eventId = String(evt.id).startsWith(`${cfg.league}-`) ? String(evt.id) : `${cfg.league}-${evt.id}`;

      // Weather snapshot if outdoor venue
      let weatherSnapshot: Record<string, any> | null = null;
      if (evt.weather) {
        weatherSnapshot = {
          displayValue: evt.weather.displayValue || null,
          temperature: evt.weather.temperature ?? null,
          conditionId: evt.weather.conditionId || null,
          highTemperature: evt.weather.highTemperature ?? null
        };
      }

      // Odds snapshot if available
      let oddsSnapshot: SlateGame['oddsSnapshot'] = null;
      const primaryOdds = competition.odds?.[0];
      if (primaryOdds) {
        const parseFiniteOdds = (val: unknown): number | null => {
          if (val === null || val === undefined || val === '') return null;
          const n = Number(val);
          return Number.isFinite(n) ? n : null;
        };
        oddsSnapshot = {
          provider: primaryOdds.provider?.name || 'ESPN/DraftKings',
          details: primaryOdds.details || null,
          overUnder: primaryOdds.overUnder != null ? Number(primaryOdds.overUnder) : null,
          spread: primaryOdds.spread != null ? Number(primaryOdds.spread) : null,
          awayMoneyLine: parseFiniteOdds(primaryOdds.moneyline?.away?.close?.odds ?? primaryOdds.awayMoneyLine),
          homeMoneyLine: parseFiniteOdds(primaryOdds.moneyline?.home?.close?.odds ?? primaryOdds.homeMoneyLine)
        };
      }

      const isCompleted = Boolean(evt.status?.type?.completed);
      const homeScore = homeComp.score != null ? Number(homeComp.score) : undefined;
      const awayScore = awayComp.score != null ? Number(awayComp.score) : undefined;

      games.push({
        eventId,
        sport: cfg.sportKey,
        league: cfg.league,
        homeTeam,
        awayTeam,
        commenceTime,
        gameDate,
        weatherSnapshot,
        oddsSnapshot,
        rawEvent: {
          id: evt.id,
          completed: isCompleted,
          homeScore,
          awayScore,
          status: evt.status?.type?.name
        }
      });
    }

    return games;
  } catch (err) {
    return [];
  }
}

/**
 * Bare ESPN event id: 'mens-college-basketball-401922235' -> '401922235'. A stored judgment keeps the
 * league prefix, the ESPN payload uses the bare id; match on the digits.
 */
export function espnBareEventId(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const m = raw.match(/(\d+)$/);
  return m?.[1] ?? raw;
}

/** Shifts an ESPN YYYYMMDD board date by whole days. */
function shiftEspnDate(espnDate: string, days: number): string {
  const y = Number(espnDate.slice(0, 4));
  const m = Number(espnDate.slice(4, 6));
  const d = Number(espnDate.slice(6, 8));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return espnDate;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10).replace(/-/g, '');
}

export interface DaySlateOptions {
  /**
   * Extra ESPN board days on each side of the requested date. Default 0: the morning run asks for its own
   * date only. A backfill uses 1 because the ESPN board is Eastern-day based and a Central-time game can
   * sit on the board day before or after its game_date.
   */
  previousDays?: number;
  nextDays?: number;
  /** Run-level deadline signal; abort is a soft failure per league fetch. */
  signal?: AbortSignal;
}

/**
 * Fetches the day's full slate across all configured ESPN leagues, optionally with neighbour board days.
 */
export async function fetchDaySlate(
  dateInput?: string,
  fetchFn: typeof fetch = fetch,
  options: DaySlateOptions = {}
): Promise<{ gameDate: string; activeSports: string[]; games: SlateGame[] }> {
  const { gameDate, espnDate } = sanitizeDateStrings(dateInput);
  const previousDays = Math.max(0, Math.min(7, Math.floor(options.previousDays ?? 0)));
  const nextDays = Math.max(0, Math.min(7, Math.floor(options.nextDays ?? 0)));

  // Requested board first so a duplicate event keeps the requested date.
  const boards: Array<{ espnDate: string; gameDate: string }> = [];
  for (let i = previousDays; i >= 1; i--) {
    const shifted = shiftEspnDate(espnDate, -i);
    boards.push({ espnDate: shifted, gameDate: `${shifted.slice(0, 4)}-${shifted.slice(4, 6)}-${shifted.slice(6, 8)}` });
  }
  boards.push({ espnDate, gameDate });
  for (let i = 1; i <= nextDays; i++) {
    const shifted = shiftEspnDate(espnDate, i);
    boards.push({ espnDate: shifted, gameDate: `${shifted.slice(0, 4)}-${shifted.slice(4, 6)}-${shifted.slice(6, 8)}` });
  }

  const tasks: Array<{ cfg: EspnLeagueConfig; board: { espnDate: string; gameDate: string } }> = [];
  for (const cfg of ESPN_LEAGUES) {
    for (const board of boards) tasks.push({ cfg, board });
  }

  const results = await Promise.allSettled(
    tasks.map(({ cfg, board }) => fetchLeagueScoreboard(cfg, board.espnDate, board.gameDate, fetchFn, options.signal))
  );

  const allGames: SlateGame[] = [];
  const seenEventIds = new Set<string>();
  const activeSportsSet = new Set<string>();

  results.forEach((res, index) => {
    if (res.status !== 'fulfilled' || res.value.length === 0) return;
    const task = tasks[index];
    if (!task) return;
    activeSportsSet.add(task.cfg.sportKey);
    for (const game of res.value) {
      if (seenEventIds.has(game.eventId)) continue;
      seenEventIds.add(game.eventId);
      allGames.push(game);
    }
  });

  allGames.sort((a, b) => new Date(a.commenceTime).getTime() - new Date(b.commenceTime).getTime());

  return {
    gameDate,
    activeSports: Array.from(activeSportsSet),
    games: allGames
  };
}
