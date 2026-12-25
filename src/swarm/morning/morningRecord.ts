import type { SlateGame, MorningJudgeOutput } from './types.ts';
import type { JudgmentV2 } from './judgment.ts';
import type { PregameLearningContext } from './supabase.ts';
import type { ValidatedEventContextRow } from './gameContext.ts';

export const MORNING_RECORD_SCHEMA_VERSION = 1 as const;

export interface MorningRecordTeamForm {
  wins: number | null;
  losses: number | null;
  sampleCount: number | null;
  avgMargin: number | null;
  recent: string[];
}

export interface MorningRecordInjuries {
  home: string[];
  away: string[];
  source: 'snapshot' | 'raw_event' | 'unavailable';
}

export interface MorningRecordRatings {
  home: number | null;
  away: number | null;
  source: 'raw_event' | 'snapshot_form_margin' | 'unavailable';
}

export interface MorningRecordWeather {
  condition: string | null;
  tempC: number | null;
  windKph: number | null;
  precipProb: number | null;
  domeClosed: boolean | null;
  source: 'snapshot' | 'game_snapshot' | 'unavailable';
}

export interface MorningRecordPublicMoney {
  homePercent: number | null;
  awayPercent: number | null;
  source: 'snapshot' | 'raw_event' | 'unavailable';
}

export interface MorningRecordFanDuelPrice {
  book: string;
  spreadHome: number | null;
  spreadAway: number | null;
  total: number | null;
  mlHome: number | null;
  mlAway: number | null;
}

export interface MorningRecordKeyNumbers {
  fanDuelPrice: MorningRecordFanDuelPrice;
  spread: number | null;
  total: number | null;
  injuries: MorningRecordInjuries;
  ratings: MorningRecordRatings;
  form: {
    home: MorningRecordTeamForm;
    away: MorningRecordTeamForm;
    recent: string[];
    source: 'snapshot' | 'pregame_team_history' | 'unavailable';
  };
  weather: MorningRecordWeather;
  publicMoney: MorningRecordPublicMoney;
}

export interface MorningRecordVerdict {
  side: 'home' | 'away' | 'pass';
  likelyWinner: string | null;
  winProbHome: number | null;
  projMargin: number | null;
  projTotal: number | null;
  totalLean: 'over' | 'under' | 'none';
}

export interface MorningRecord {
  schemaVersion: typeof MORNING_RECORD_SCHEMA_VERSION;
  eventId: string;
  gameDate: string;
  sport: string;
  homeTeam: string;
  awayTeam: string;
  commenceTime: string;
  verdict: MorningRecordVerdict;
  confidence: number;
  reasons: string[];
  /** Advisory critic verdict. false means dissent; null means critic did not answer. */
  critic_agreed: boolean | null;
  /** Short critic reason or the critic-unavailable note. */
  critic_reason: string | null;
  keyNumbers: MorningRecordKeyNumbers;
  recordedAt: string;
}

export interface BuildMorningRecordInput {
  game: SlateGame;
  judgment: MorningJudgeOutput | JudgmentV2;
  pregame?: PregameLearningContext | null;
  contextSnapshot?: ValidatedEventContextRow | null;
  critic?: { agreed: boolean | null; reason: string | null } | null;
  now?: Date;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampConfidence(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
}

function formatInjury(item: any): string {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const name = String(item.player_name ?? item.name ?? item.player ?? '').trim();
  const status = String(item.status ?? '').trim();
  const reason = String(item.reason ?? item.note ?? '').trim();
  if (!name) return '';
  const statusPart = status ? ` (${status}${reason ? `: ${reason}` : ''})` : reason ? ` (${reason})` : '';
  return `${name}${statusPart}`;
}

function normalizeInjuryList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(formatInjury).filter((s) => s.length > 0).slice(0, 12);
}

function teamMatches(team: { id?: string | null; name?: string | null }, id: string | null | undefined, name: string | null | undefined): boolean {
  const tid = String(team.id ?? '').trim().toLowerCase();
  const tname = String(team.name ?? '').trim().toLowerCase();
  const candidateId = String(id ?? '').trim().toLowerCase();
  const candidateName = String(name ?? '').trim().toLowerCase();
  if (tid && candidateId && tid === candidateId) return true;
  if (tname && candidateName && (tname === candidateName || tname.includes(candidateName) || candidateName.includes(tname))) return true;
  return false;
}

function buildFormSummary(items: any[], teamId: string | null | undefined, teamName: string | null | undefined): MorningRecordTeamForm {
  const matching = items.filter((item) => teamMatches({ id: item?.team_id, name: item?.team_name }, teamId, teamName));
  let wins = 0;
  let losses = 0;
  let sampleCount = 0;
  let marginSum = 0;
  let marginCount = 0;
  const recent: string[] = [];
  for (const item of matching) {
    sampleCount += 1;
    const result = String(item?.result ?? '').toUpperCase();
    if (result === 'W') wins += 1;
    else if (result === 'L') losses += 1;
    const margin = finiteNumber(item?.margin);
    if (margin !== null) {
      marginSum += margin;
      marginCount += 1;
    }
    if (recent.length < 3) {
      const opponent = String(item?.opponent_name ?? item?.opponent ?? item?.opponent_id ?? '').trim();
      const score = finiteNumber(item?.points_for) !== null && finiteNumber(item?.points_against) !== null
        ? `${finiteNumber(item?.points_for)}-${finiteNumber(item?.points_against)}`
        : '';
      const parts = [result || '?', opponent ? `vs ${opponent}` : '', score, margin !== null ? `margin ${margin > 0 ? '+' : ''}${margin}` : '']
        .filter(Boolean)
        .join(' ');
      if (parts) recent.push(parts);
    }
  }
  return {
    wins: sampleCount > 0 ? wins : null,
    losses: sampleCount > 0 ? losses : null,
    sampleCount: sampleCount > 0 ? sampleCount : null,
    avgMargin: marginCount > 0 ? Math.round((marginSum / marginCount) * 100) / 100 : null,
    recent
  };
}

function buildRatings(input: {
  game: SlateGame;
  snapshot: ValidatedEventContextRow | null;
  homeForm: MorningRecordTeamForm;
  awayForm: MorningRecordTeamForm;
}): MorningRecordRatings {
  const rawRatings = (input.game.rawEvent as any)?.ratings ?? (input.snapshot?.sections as any)?.ratings;
  if (rawRatings && typeof rawRatings === 'object') {
    const home = finiteNumber(rawRatings.home ?? rawRatings.homeRating ?? rawRatings.home_rating);
    const away = finiteNumber(rawRatings.away ?? rawRatings.awayRating ?? rawRatings.away_rating);
    if (home !== null || away !== null) {
      return { home, away, source: 'raw_event' };
    }
  }
  if (input.homeForm.avgMargin !== null || input.awayForm.avgMargin !== null) {
    return { home: input.homeForm.avgMargin, away: input.awayForm.avgMargin, source: 'snapshot_form_margin' };
  }
  return { home: null, away: null, source: 'unavailable' };
}

function buildInjuries(input: {
  game: SlateGame;
  snapshot: ValidatedEventContextRow | null;
}): MorningRecordInjuries {
  const homeTeamName = input.game.homeTeam;
  const awayTeamName = input.game.awayTeam;
  const section = input.snapshot?.sections;
  const sectionGame = section?.game;
  if (section && Array.isArray(section.injuries)) {
    const home: string[] = [];
    const away: string[] = [];
    for (const item of section.injuries) {
      const formatted = formatInjury(item);
      if (!formatted) continue;
      if (teamMatches({ id: item?.team_id }, sectionGame?.home_team_id, homeTeamName)) home.push(formatted);
      else if (teamMatches({ id: item?.team_id }, sectionGame?.away_team_id, awayTeamName)) away.push(formatted);
    }
    return { home: home.slice(0, 12), away: away.slice(0, 12), source: 'snapshot' };
  }
  const raw = (input.game.rawEvent as any)?.injuries ?? (input.game.rawEvent as any)?.injuryReport;
  if (raw && typeof raw === 'object') {
    const home = normalizeInjuryList(raw.home ?? raw.homeTeam ?? raw.home_team);
    const away = normalizeInjuryList(raw.away ?? raw.awayTeam ?? raw.away_team);
    if (home.length > 0 || away.length > 0 || Array.isArray(raw.home) || Array.isArray(raw.away)) {
      return { home, away, source: 'raw_event' };
    }
  }
  if (Array.isArray(input.game.rawEvent?.injuries)) {
    return { home: [], away: [], source: 'raw_event' };
  }
  return { home: [], away: [], source: 'unavailable' };
}

function buildWeather(input: {
  game: SlateGame;
  snapshot: ValidatedEventContextRow | null;
}): MorningRecordWeather {
  const sectionWeather = input.snapshot?.sections?.weather;
  if (sectionWeather && typeof sectionWeather === 'object') {
    return {
      condition: sectionWeather.condition ?? null,
      tempC: finiteNumber(sectionWeather.temp_c),
      windKph: finiteNumber(sectionWeather.wind_kph),
      precipProb: finiteNumber(sectionWeather.precip_prob),
      domeClosed: typeof sectionWeather.dome_closed === 'boolean' ? sectionWeather.dome_closed : null,
      source: 'snapshot'
    };
  }
  const rawWeather = input.game.weatherSnapshot as Record<string, any> | null;
  if (rawWeather && typeof rawWeather === 'object') {
    return {
      condition: rawWeather.condition ?? rawWeather.description ?? rawWeather.summary ?? null,
      tempC: finiteNumber(rawWeather.tempC ?? rawWeather.temperature ?? rawWeather.temp_c ?? rawWeather.temp),
      windKph: finiteNumber(rawWeather.windKph ?? rawWeather.wind_speed ?? rawWeather.wind_kph ?? rawWeather.wind),
      precipProb: finiteNumber(rawWeather.precipProb ?? rawWeather.precipitation_probability ?? rawWeather.precip_prob),
      domeClosed: typeof rawWeather.domeClosed === 'boolean'
        ? rawWeather.domeClosed
        : typeof rawWeather.isIndoor === 'boolean'
          ? rawWeather.isIndoor
          : null,
      source: 'game_snapshot'
    };
  }
  return { condition: null, tempC: null, windKph: null, precipProb: null, domeClosed: null, source: 'unavailable' };
}

function buildPublicMoney(input: {
  game: SlateGame;
  snapshot: ValidatedEventContextRow | null;
}): MorningRecordPublicMoney {
  const raw = (input.snapshot?.sections as any)?.public_money
    ?? (input.snapshot?.sections as any)?.publicMoney
    ?? (input.game.rawEvent as any)?.publicMoney
    ?? (input.game.rawEvent as any)?.public_money;
  if (raw && typeof raw === 'object') {
    const home = finiteNumber(raw.homePercent ?? raw.home_percent ?? raw.home ?? raw.homeTicketPct ?? raw.home_ticket_pct);
    const away = finiteNumber(raw.awayPercent ?? raw.away_percent ?? raw.away ?? raw.awayTicketPct ?? raw.away_ticket_pct);
    if (home !== null || away !== null) {
      return { homePercent: home, awayPercent: away, source: 'raw_event' };
    }
  }
  return { homePercent: null, awayPercent: null, source: 'unavailable' };
}

export function buildMorningRecord(input: BuildMorningRecordInput): MorningRecord {
  const { game, judgment } = input;
  const now = input.now ?? new Date();
  const snapshot = input.contextSnapshot ?? null;
  const pregame = input.pregame ?? null;
  const isV2 = 'schemaVersion' in judgment && (judgment as JudgmentV2).schemaVersion === 2;
  const v1 = judgment as MorningJudgeOutput;
  const v2 = judgment as JudgmentV2;

  const side: MorningRecordVerdict['side'] = isV2
    ? v2.side
    : v1.likelyWinner === game.homeTeam
      ? 'home'
      : v1.likelyWinner === game.awayTeam
        ? 'away'
        : v1.winProbHome > 0.5
          ? 'home'
          : v1.winProbHome < 0.5
            ? 'away'
            : 'pass';

  const confidence = isV2
    ? clampConfidence(v2.confidence)
    : clampConfidence(Math.abs(v1.winProbHome - 0.5) * 2);

  const reasons = isV2
    ? v2.reasons.map((r) => String(r).trim()).filter(Boolean).slice(0, 3)
    : v1.arguments.map((a) => String(a.claim ?? '').trim()).filter(Boolean).slice(0, 3);

  const latest = pregame?.lineMovement?.latestSnapshot ?? null;
  const odds = game.oddsSnapshot;
  const spreadHome = finiteNumber(latest?.spread ?? odds?.spread);
  const total = finiteNumber(latest?.total ?? odds?.overUnder);
  const mlHome = finiteNumber(latest?.mlHome ?? odds?.homeMoneyLine);
  const mlAway = finiteNumber(latest?.mlAway ?? odds?.awayMoneyLine);
  const spreadAway = finiteNumber((snapshot?.sections?.odds ?? []).find((o) => o.book?.toLowerCase() === 'fanduel')?.spread_away)
    ?? (spreadHome !== null && spreadHome !== 0 ? -spreadHome : null);
  const book = String(latest?.book ?? odds?.provider ?? 'unknown').trim().toLowerCase() || 'unknown';

  const formItems = snapshot?.sections?.form ?? [];
  const snapshotHomeForm = buildFormSummary(formItems, snapshot?.sections?.game.home_team_id, game.homeTeam);
  const snapshotAwayForm = buildFormSummary(formItems, snapshot?.sections?.game.away_team_id, game.awayTeam);
  const pregameHistory = pregame?.teamHistory;
  const hasSnapshotForm = formItems.length > 0;
  const hasPregameForm = Boolean(pregameHistory && pregameHistory.sampleCount > 0);
  const emptyForm = (): MorningRecordTeamForm => ({ wins: null, losses: null, sampleCount: null, avgMargin: null, recent: [] });
  const fallbackForm = hasPregameForm
    ? {
        wins: pregameHistory!.wins,
        losses: pregameHistory!.losses,
        sampleCount: pregameHistory!.sampleCount,
        avgMargin: pregameHistory!.avgMargin,
        recent: pregameHistory!.recentNotes.slice(0, 3)
      }
    : null;
  const homeForm = hasSnapshotForm ? snapshotHomeForm : fallbackForm ? { ...fallbackForm, recent: [] } : emptyForm();
  const awayForm = hasSnapshotForm ? snapshotAwayForm : fallbackForm ? { ...fallbackForm, recent: [] } : emptyForm();

  const injuries = buildInjuries({ game, snapshot });
  const ratings = buildRatings({ game, snapshot, homeForm, awayForm });
  const weather = buildWeather({ game, snapshot });
  const publicMoney = buildPublicMoney({ game, snapshot });

  return {
    schemaVersion: MORNING_RECORD_SCHEMA_VERSION,
    eventId: game.eventId,
    gameDate: game.gameDate,
    sport: game.sport,
    homeTeam: game.homeTeam,
    awayTeam: game.awayTeam,
    commenceTime: game.commenceTime,
    verdict: {
      side,
      likelyWinner: isV2
        ? side === 'home'
          ? game.homeTeam
          : side === 'away'
            ? game.awayTeam
            : null
        : v1.likelyWinner ?? null,
      winProbHome: isV2 ? null : finiteNumber(v1.winProbHome),
      projMargin: isV2 ? finiteNumber(v2.projMargin) : finiteNumber(-v1.fairSpread),
      projTotal: isV2 ? finiteNumber(v2.projTotal) : finiteNumber(v1.fairTotal),
      totalLean: isV2
        ? v2.totalLean === 'pass'
          ? 'none'
          : v2.totalLean
        : v1.totalLean ?? 'none'
    },
    confidence,
    reasons,
    critic_agreed: input.critic?.agreed ?? null,
    critic_reason: input.critic?.reason ?? null,
    keyNumbers: {
      fanDuelPrice: {
        book,
        spreadHome,
        spreadAway,
        total,
        mlHome,
        mlAway
      },
      spread: spreadHome,
      total,
      injuries,
      ratings,
      form: {
        home: homeForm,
        away: awayForm,
        recent: hasPregameForm ? pregameHistory!.recentNotes.slice(0, 3) : [],
        source: hasSnapshotForm ? 'snapshot' : hasPregameForm ? 'pregame_team_history' : 'unavailable'
      },
      weather,
      publicMoney
    },
    recordedAt: now.toISOString()
  };
}

/**
 * Recovers a morning record from a raw game_judgments row. New rows carry
 * model_snapshot.morning_record; older rows are upgraded from the stored judgment columns.
 */
export function morningRecordFromJudgmentRow(row: Record<string, any>): MorningRecord | null {
  const stored = row?.model_snapshot?.morning_record;
  if (stored && typeof stored === 'object' && stored.schemaVersion === MORNING_RECORD_SCHEMA_VERSION) {
    return stored as MorningRecord;
  }
  const eventId = String(row?.event_id ?? '').trim();
  if (!eventId) return null;
  const homeTeam = String(row?.home_team ?? '').trim();
  const awayTeam = String(row?.away_team ?? '').trim();
  const rawV2 = row?.schema_version === 2 || row?.side !== undefined || row?.proj_margin !== undefined;
  const side = row?.side === 'home' || row?.side === 'away' || row?.side === 'pass'
    ? row.side
    : row?.likely_winner === homeTeam
      ? 'home'
      : row?.likely_winner === awayTeam
        ? 'away'
        : 'pass';
  const generated: MorningJudgeOutput | JudgmentV2 = rawV2
    ? {
        schemaVersion: 2,
        eventId,
        sport: String(row?.sport ?? ''),
        side,
        projMargin: finiteNumber(row?.proj_margin) ?? 0,
        projTotal: finiteNumber(row?.proj_total) ?? 1,
        totalLean: row?.total_lean === 'over' || row?.total_lean === 'under' ? row.total_lean : 'pass',
        confidence: finiteNumber(row?.confidence) ?? 0,
        reasons: Array.isArray(row?.reasons) && row.reasons.length > 0 ? row.reasons : ['no reasons stored']
      }
    : {
        likelyWinner: row?.likely_winner ?? '',
        winProbHome: finiteNumber(row?.win_prob_home) ?? 0.5,
        winProbAway: finiteNumber(row?.win_prob_away) ?? 0.5,
        fairSpread: finiteNumber(row?.fair_spread) ?? 0,
        fairTotal: finiteNumber(row?.fair_total),
        totalLean: row?.total_lean === 'over' || row?.total_lean === 'under' ? row.total_lean : 'none',
        arguments: Array.isArray(row?.arguments)
          ? row.arguments.map((a: any) => ({ claim: String(a?.claim ?? ''), advocate: 'judge' as const, weight: 'medium' as const })).filter((a: any) => a.claim)
          : [],
        invalidationConditions: [],
        dataAsOf: String(row?.data_as_of ?? row?.judged_at ?? new Date().toISOString()),
        workflowId: row?.workflow_id ?? null
      };
  const game: SlateGame = {
    eventId,
    sport: String(row?.sport ?? ''),
    league: String(row?.league ?? ''),
    homeTeam,
    awayTeam,
    commenceTime: String(row?.commence_time ?? ''),
    gameDate: String(row?.game_date ?? ''),
    weatherSnapshot: row?.weather_snapshot ?? null,
    oddsSnapshot: row?.odds_snapshot ?? null
  };
  const judgedAt = typeof row?.judged_at === 'string' && !Number.isNaN(Date.parse(row.judged_at))
    ? new Date(row.judged_at)
    : undefined;
  return buildMorningRecord({
    game,
    judgment: generated,
    now: judgedAt
  });
}
