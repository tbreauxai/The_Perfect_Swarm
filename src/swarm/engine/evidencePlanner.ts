import { isIndoorLeagueGame } from '../tools/duelodds/environmentWeather.ts';
import { isEmptyToolSummary } from '../tools/pullBeforePass.ts';
import { weatherTotalVote, type UnifiedGameDossierEntry } from './unifiedDossier.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import type { ValidatedEventContextRow } from '../morning/gameContext.ts';
import type { SeedManifest } from '../server/slimPayload.ts';
import type { SlateGame } from '../morning/types.ts';
import type { PregameLearningContext } from '../morning/supabase.ts';
import {
  formatInjuryUnknown,
  isInjuryUnknownOrUnavailable,
  normalizeInjurySummary,
  type InjuryDataState,
} from '../injuryState.ts';

/** AG10: default-off flag for the deterministic per-game evidence plan. */
export const GAME_EVIDENCE_PLAN_ENV = 'GAME_EVIDENCE_PLAN';

/** A later scoped-pull pass may spend at most this many calls per game. */
export const MAX_EVIDENCE_PLANNED_CALLS = 3;

export type EvidencePriority = 'high' | 'medium' | 'low';

export type EvidenceItemId =
  | 'posted_lines'
  | 'board_data'
  | 'injury_status'
  | 'weather_extreme'
  | 'line_movement'
  | 'recent_form';

export interface EvidenceChecklistItem {
  id: EvidenceItemId;
  label: string;
  requiredTool: string;
  priority: EvidencePriority;
  satisfied: boolean;
  reason: string;
}

export interface PlannedEvidenceCall {
  tool: string;
  priority: EvidencePriority;
  itemIds: EvidenceItemId[];
}

export interface GameEvidencePlan {
  eventId: string;
  items: EvidenceChecklistItem[];
  unsatisfiedItems: EvidenceChecklistItem[];
  plannedToolCalls: PlannedEvidenceCall[];
  ready: boolean;
  summary: string;
}

export interface GameEvidenceFacts {
  eventId: string;
  sport?: string;
  homeTeam?: string;
  awayTeam?: string;
  postedLines?: {
    spread?: number | null;
    total?: number | null;
    homeMoneyLine?: number | null;
    awayMoneyLine?: number | null;
    details?: string | null;
  } | null;
  boardData?: { present?: boolean; summary?: string | null } | null;
  injurySummary?: string | null;
  injuryStatus?: {
    present?: boolean;
    uncertain?: boolean;
    state?: InjuryDataState;
    reason?: string;
  } | null;
  weatherSummary?: string | null;
  weather?: {
    indoor?: boolean | null;
    dome?: boolean | null;
    condition?: string | null;
    tempF?: number | null;
    tempC?: number | null;
    windMph?: number | null;
    windKph?: number | null;
    precipProb?: number | null;
  } | null;
  marketSummary?: string | null;
  lineMovement?: {
    spreadDelta?: number | null;
    totalDelta?: number | null;
    steamDirection?: string | null;
    snapshotsCount?: number | null;
  } | null;
  formSummary?: string | null;
  recentForm?: { available?: boolean; sampleCount?: number | null } | null;
  toolsPulled?: string[];
}

export function isGameEvidencePlanEnabled(
  env?: Record<string, string | undefined>
): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const value = String(e?.[GAME_EVIDENCE_PLAN_ENV] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeToolName(tool: string): string {
  return String(tool || '').trim().replace(/_v1$/i, '');
}

function hasUsableSummary(summary?: string | null): boolean {
  const text = String(summary ?? '').trim();
  if (!text) return false;
  if (isInjuryUnknownOrUnavailable(text)) return false;
  if (/^(?:unavailable|n\/a|not available|error|no data)$/i.test(text)) return false;
  return !isEmptyToolSummary(text);
}

function hasPostedLines(lines: GameEvidenceFacts['postedLines']): boolean {
  if (!lines) return false;
  const values = [lines.spread, lines.total, lines.homeMoneyLine, lines.awayMoneyLine];
  if (values.some((value) => typeof value === 'number' && Number.isFinite(value))) return true;
  const details = String(lines.details ?? '').trim();
  return Boolean(details && !/^(?:no lines?|no lines posted|n\/a|unavailable)$/i.test(details));
}

function hasBoardData(facts: GameEvidenceFacts): boolean {
  if (typeof facts.boardData?.present === 'boolean') return facts.boardData.present;
  if (hasUsableSummary(facts.boardData?.summary)) return true;
  return hasPostedLines(facts.postedLines);
}

function hasRecentForm(facts: GameEvidenceFacts): boolean {
  if (facts.recentForm?.available === true) return true;
  if ((finiteOrNull(facts.recentForm?.sampleCount) ?? 0) > 0) return true;
  const summary = String(facts.formSummary ?? '').trim();
  if (!summary || /^none$/i.test(summary)) return false;
  return hasUsableSummary(summary);
}

function isWeatherIndoor(facts: GameEvidenceFacts): boolean {
  if (facts.weather?.indoor === true || facts.weather?.dome === true) return true;
  if (isIndoorLeagueGame(facts.eventId, facts.sport)) return true;
  return /\b(?:indoor|dome|climate-controlled|not applicable)\b/i.test(
    String(facts.weatherSummary ?? '')
  );
}

function weatherSummaryFromFacts(weather: GameEvidenceFacts['weather']): string {
  if (!weather) return '';
  const parts: string[] = [];
  if (weather.condition) parts.push(`Conditions: ${weather.condition}`);
  const tempF =
    finiteOrNull(weather.tempF) ??
    (finiteOrNull(weather.tempC) !== null
      ? Math.round((Number(weather.tempC) * 9) / 5 + 32)
      : null);
  if (tempF !== null) parts.push(`Temp: ${Math.round(tempF)}°F`);
  const windMph =
    finiteOrNull(weather.windMph) ??
    (finiteOrNull(weather.windKph) !== null
      ? Math.round(Number(weather.windKph) * 0.621371)
      : null);
  if (windMph !== null) parts.push(`Wind: ${Math.round(windMph)} mph`);
  const precipRaw = finiteOrNull(weather.precipProb);
  if (precipRaw !== null) {
    const pct = precipRaw <= 1 ? precipRaw * 100 : precipRaw;
    parts.push(`Precip: ${Math.round(pct)}%`);
  }
  return parts.join(' | ');
}

function hasWeatherData(facts: GameEvidenceFacts): boolean {
  return (
    hasUsableSummary(facts.weatherSummary) ||
    Boolean(weatherSummaryFromFacts(facts.weather))
  );
}

function isExtremeWeather(facts: GameEvidenceFacts): boolean {
  const combined = [
    String(facts.weatherSummary ?? ''),
    weatherSummaryFromFacts(facts.weather)
  ]
    .filter(Boolean)
    .join(' | ');
  if (!combined) return false;
  if (weatherTotalVote(combined) === 'under') return true;
  const tempF =
    finiteOrNull(facts.weather?.tempF) ??
    (finiteOrNull(facts.weather?.tempC) !== null
      ? Math.round((Number(facts.weather?.tempC) * 9) / 5 + 32)
      : null);
  return tempF !== null && tempF >= 95;
}

function hasSharpLineMove(facts: GameEvidenceFacts): boolean {
  const movement = facts.lineMovement;
  if (!movement) return false;
  const spreadDelta = finiteOrNull(movement.spreadDelta);
  const totalDelta = finiteOrNull(movement.totalDelta);
  const sport = String(facts.sport ?? '').toLowerCase();
  const totalThreshold = /(?:nhl|mlb|hockey|baseball)/.test(sport) ? 0.5 : 1.0;
  const steam = String(movement.steamDirection ?? '').trim().toLowerCase();
  return (
    (spreadDelta !== null && Math.abs(spreadDelta) >= 1.0) ||
    (totalDelta !== null && Math.abs(totalDelta) >= totalThreshold) ||
    (steam !== '' && steam !== 'neutral')
  );
}

function buildItem(
  id: EvidenceItemId,
  label: string,
  requiredTool: string,
  priority: EvidencePriority,
  satisfied: boolean,
  reason: string
): EvidenceChecklistItem {
  return { id, label, requiredTool, priority, satisfied, reason };
}

/**
 * AG10: deterministic per-game evidence checklist. No model calls and no network calls.
 * Each item names the tool that would close the gap when it is unsatisfied.
 */
export function planGameEvidence(facts: GameEvidenceFacts): GameEvidencePlan {
  const eventId = String(facts.eventId || '').trim() || 'unknown-game';
  const normalizedFacts: GameEvidenceFacts = { ...facts, eventId };

  const postedLinesOk = hasPostedLines(normalizedFacts.postedLines);
  const boardDataOk = hasBoardData(normalizedFacts);

  const injuryText = String(normalizedFacts.injurySummary ?? '').trim();
  const injuryUnknown =
    normalizedFacts.injuryStatus?.state === 'unknown' ||
    normalizedFacts.injuryStatus?.state === 'unavailable' ||
    isInjuryUnknownOrUnavailable(injuryText);
  const injuryPresent =
    normalizedFacts.injuryStatus?.present === true ||
    (!injuryUnknown && normalizedFacts.injuryStatus?.present !== false && hasUsableSummary(injuryText));
  const injuryUncertain =
    normalizedFacts.injuryStatus?.uncertain === true ||
    /\buncertain_questionable\b/i.test(injuryText);
  const injuryOk = injuryPresent && !injuryUncertain;

  const indoor = isWeatherIndoor(normalizedFacts);
  const weatherKnown = hasWeatherData(normalizedFacts);
  const extremeWeather = isExtremeWeather(normalizedFacts);
  const weatherToolEvidence = hasUsableSummary(normalizedFacts.weatherSummary);
  const weatherOk = indoor || (weatherKnown && (!extremeWeather || weatherToolEvidence));

  const marketEvidence = hasUsableSummary(normalizedFacts.marketSummary);
  const sharpMove = hasSharpLineMove(normalizedFacts);
  const lineMovementOk = marketEvidence || !sharpMove;

  const formOk = hasRecentForm(normalizedFacts);

  const items: EvidenceChecklistItem[] = [
    buildItem(
      'posted_lines',
      'Posted lines',
      'get_market_movement',
      'high',
      postedLinesOk,
      postedLinesOk ? 'posted_lines_present' : 'missing_posted_lines'
    ),
    buildItem(
      'board_data',
      'Board data',
      'get_market_movement',
      'high',
      boardDataOk,
      boardDataOk ? 'board_data_present' : 'missing_board_data'
    ),
    buildItem(
      'injury_status',
      'Injury/roster status',
      'get_injury_and_roster_delta',
      'high',
      injuryOk,
      injuryOk
        ? 'injury_status_present'
        : injuryUncertain
          ? 'uncertain_injury_status'
          : 'missing_injury_status'
    ),
    buildItem(
      'weather_extreme',
      'Extreme weather',
      'get_environment_and_weather',
      'medium',
      weatherOk,
      weatherOk
        ? indoor
          ? 'indoor_or_dome'
          : extremeWeather
            ? 'extreme_weather_covered'
            : 'weather_within_range'
        : !weatherKnown
          ? 'missing_weather'
          : 'extreme_weather_needs_tool'
    ),
    buildItem(
      'line_movement',
      'Sharp line movement',
      'get_market_movement',
      'high',
      lineMovementOk,
      lineMovementOk
        ? marketEvidence
          ? 'market_evidence_present'
          : 'no_sharp_move'
        : 'line_moved_beyond_threshold'
    ),
    buildItem(
      'recent_form',
      'Recent form',
      'get_matchup_fundamentals',
      'medium',
      formOk,
      formOk ? 'recent_form_present' : 'missing_recent_form'
    )
  ];

  const unsatisfiedItems = items.filter((item) => !item.satisfied);
  const priorityRank: Record<EvidencePriority, number> = { high: 0, medium: 1, low: 2 };
  const plannedByTool = new Map<string, PlannedEvidenceCall>();
  for (const item of unsatisfiedItems) {
    const tool = normalizeToolName(item.requiredTool);
    const existing = plannedByTool.get(tool);
    if (existing) {
      if (!existing.itemIds.includes(item.id)) existing.itemIds.push(item.id);
      if (priorityRank[item.priority] < priorityRank[existing.priority]) {
        existing.priority = item.priority;
      }
      continue;
    }
    plannedByTool.set(tool, {
      tool,
      priority: item.priority,
      itemIds: [item.id]
    });
  }
  const plannedToolCalls = Array.from(plannedByTool.values())
    .sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority])
    .slice(0, MAX_EVIDENCE_PLANNED_CALLS);

  const ready = unsatisfiedItems.length === 0;
  const summary = ready
    ? 'evidence ready'
    : `evidence gaps: ${unsatisfiedItems.map((item) => item.id).join(', ')}`;

  return {
    eventId,
    items,
    unsatisfiedItems,
    plannedToolCalls,
    ready,
    summary
  };
}

export function formatEvidencePlanLog(plan: GameEvidencePlan): string {
  if (plan.ready || plan.unsatisfiedItems.length === 0) {
    return `[EvidencePlan] event=${plan.eventId} evidence ready`;
  }
  return `[EvidencePlan] event=${plan.eventId} evidence gaps: ${plan.unsatisfiedItems
    .map((item) => item.id)
    .join(', ')}`;
}

export function formatKnownGapsForCritic(
  input?: GameEvidencePlan | EvidenceChecklistItem[] | null
): string {
  const items = Array.isArray(input) ? input : input?.unsatisfiedItems ?? [];
  const gaps = items.filter((item) => item && !item.satisfied);
  if (gaps.length === 0) return '';
  const labels = gaps
    .slice(0, 8)
    .map((item) => `${item.id} [${item.requiredTool}]`);
  return `Known gaps (system did not pull; do not veto solely for these missing items): ${labels.join('; ')}`;
}

export function buildGameEvidenceFactsFromHeader(header: GameHeader): GameEvidenceFacts {
  const optionText = (header.options || [])
    .map((option) => String(option?.text || '').trim())
    .filter(Boolean)
    .join(' | ');
  return {
    eventId: header.eventId,
    sport: header.sport,
    homeTeam: header.home,
    awayTeam: header.away,
    postedLines: optionText ? { details: optionText } : null,
    boardData: { present: Boolean(header.eventId), summary: optionText || undefined }
  };
}

export function buildGameEvidenceFactsFromDossierEntry(
  entry: UnifiedGameDossierEntry,
  header?: GameHeader
): GameEvidenceFacts {
  const optionText = (header?.options || [])
    .map((option) => String(option?.text || '').trim())
    .filter(Boolean)
    .join(' | ');
  const rowsText = String(entry.rows || '').trim();
  const boardText = [optionText, rowsText].filter(Boolean).join(' | ');
  const injuryResolved = normalizeInjurySummary(
    entry.injuries,
    entry.injuryStatusReason || 'missing_injury_data: no injury read carried for this game'
  );
  return {
    eventId: entry.eventId,
    sport: entry.sport || header?.sport,
    homeTeam: header?.home,
    awayTeam: header?.away,
    postedLines: boardText ? { details: boardText } : null,
    boardData: { present: Boolean(header || rowsText), summary: boardText || undefined },
    injurySummary: injuryResolved.text,
    injuryStatus: {
      present: injuryResolved.state === 'available',
      uncertain: /\buncertain_questionable\b/i.test(injuryResolved.text),
      state: injuryResolved.state,
      ...(injuryResolved.reason ? { reason: injuryResolved.reason } : {})
    },
    weatherSummary: entry.weather,
    // The two-hop fetcher skips weather for indoor leagues and roofed games.
    weather: entry.weather === undefined ? { indoor: true } : null,
    marketSummary: entry.market,
    formSummary: entry.fundamentals
  };
}

export function buildGameEvidenceFactsFromPreloadedContext(
  row: ValidatedEventContextRow
): GameEvidenceFacts {
  const sections = row.sections;
  if (!sections) {
    const reason = 'missing_section: game context has no sections';
    return {
      eventId: row.event_id,
      sport: row.sport,
      postedLines: null,
      boardData: { present: false },
      injurySummary: formatInjuryUnknown(reason),
      injuryStatus: { present: false, uncertain: false, state: 'unknown', reason }
    };
  }

  const odds = Array.isArray(sections.odds) ? sections.odds : [];
  const currentOdds = [...odds].reverse().find((item) => !item.is_opening) || odds[odds.length - 1];
  const openingOdds = odds.find((item) => item.is_opening) || odds[0];
  const postedLines = currentOdds
    ? {
        spread: finiteOrNull(currentOdds.spread_home),
        total: finiteOrNull(currentOdds.total),
        homeMoneyLine: finiteOrNull(currentOdds.ml_home),
        awayMoneyLine: finiteOrNull(currentOdds.ml_away),
        details: odds.length > 0 ? 'context_odds' : null
      }
    : null;

  const injuries = Array.isArray(sections.injuries) ? sections.injuries : [];
  const injuryStatusValue = row.source_status?.injuries?.status;
  const injuryStatusPresent = injuries.length > 0;
  const injuryUnavailableReason = `source_status=${injuryStatusValue || 'missing'}: injury feed returned no injury items`;
  const injurySummary =
    injuries.length > 0
      ? injuries
          .map((injury) => {
            const position = injury.position ? ` (${injury.position})` : '';
            const reason = injury.reason ? ` (${injury.reason})` : '';
            return `${injury.player_name}${position}:${injury.status}${reason}`;
          })
          .join(', ')
      : formatInjuryUnknown(injuryUnavailableReason);
  const injuryUncertain = injuries.some(
    (injury) => injury.status === 'questionable' || injury.status === 'doubtful'
  );

  const weather = sections.weather;
  const weatherSummary = weather
    ? [
        weather.condition ? `Conditions: ${weather.condition}` : '',
        weather.temp_c !== null && weather.temp_c !== undefined
          ? `Temp: ${Math.round((Number(weather.temp_c) * 9) / 5 + 32)}°F`
          : '',
        weather.wind_kph !== null && weather.wind_kph !== undefined
          ? `Wind: ${Math.round(Number(weather.wind_kph) * 0.621371)} mph`
          : '',
        weather.precip_prob !== null && weather.precip_prob !== undefined
          ? `Precip: ${Math.round(Number(weather.precip_prob) <= 1 ? Number(weather.precip_prob) * 100 : Number(weather.precip_prob))}%`
          : ''
      ]
        .filter(Boolean)
        .join(' | ')
    : undefined;

  const form = Array.isArray(sections.form) ? sections.form : [];
  const formSummary =
    form.length > 0
      ? form
          .slice(0, 5)
          .map((item) => `${item.result}(${item.points_for}-${item.points_against})`)
          .join(', ')
      : undefined;

  const openSpread = finiteOrNull(openingOdds?.spread_home);
  const currSpread = finiteOrNull(currentOdds?.spread_home);
  const openTotal = finiteOrNull(openingOdds?.total);
  const currTotal = finiteOrNull(currentOdds?.total);
  const spreadDelta =
    openSpread !== null && currSpread !== null
      ? Math.round((currSpread - openSpread) * 100) / 100
      : null;
  const totalDelta =
    openTotal !== null && currTotal !== null
      ? Math.round((currTotal - openTotal) * 100) / 100
      : null;
  let steamDirection: 'home_steam' | 'away_steam' | 'neutral' = 'neutral';
  if (spreadDelta !== null) {
    if (spreadDelta <= -0.5) steamDirection = 'home_steam';
    else if (spreadDelta >= 0.5) steamDirection = 'away_steam';
  }

  return {
    eventId: row.event_id,
    sport: row.sport,
    homeTeam: sections.game.home_team,
    awayTeam: sections.game.away_team,
    postedLines,
    boardData: { present: odds.length > 0, summary: odds.length > 0 ? 'context_odds' : undefined },
    injurySummary,
    injuryStatus: {
      present: injuryStatusPresent,
      uncertain: injuryUncertain,
      state: injuryStatusPresent ? 'available' : 'unknown',
      ...(injuryStatusPresent ? {} : { reason: injuryUnavailableReason })
    },
    weatherSummary,
    weather: {
      indoor: sections.venue?.indoor === true || weather?.dome_closed === true,
      condition: weather?.condition ?? null,
      tempC: finiteOrNull(weather?.temp_c),
      windKph: finiteOrNull(weather?.wind_kph),
      precipProb: finiteOrNull(weather?.precip_prob)
    },
    lineMovement:
      odds.length > 0
        ? {
            spreadDelta,
            totalDelta,
            steamDirection,
            snapshotsCount: odds.length
          }
        : null,
    formSummary,
    recentForm: { available: form.length > 0, sampleCount: form.length }
  };
}

export function buildGameEvidenceFactsFromSeedManifest(
  manifest: SeedManifest,
  curatedDossier?: { sections?: Array<{ tool?: string; success?: boolean; summary?: string }> } | null
): GameEvidenceFacts {
  const sections = Array.isArray(curatedDossier?.sections) ? curatedDossier.sections : [];
  const summaryFor = (tool: string): string | undefined => {
    const section = sections.find(
      (candidate) =>
        normalizeToolName(String(candidate?.tool || '')) === tool &&
        candidate?.success !== false
    );
    const summary = String(section?.summary ?? '').trim();
    return summary || undefined;
  };
  const injurySection = sections.find(
    (candidate) => normalizeToolName(String(candidate?.tool || '')) === 'get_injury_and_roster_delta'
  );
  const rawInjurySummary = String(injurySection?.summary ?? '').trim();
  const injuryFallbackReason = !injurySection
    ? 'missing_injury_section: injury tool did not run'
    : injurySection.success === false
      ? `feed_error: ${rawInjurySummary || 'injury tool failed'}`
      : rawInjurySummary
        ? 'injury_data_unavailable: injury summary had no usable data'
        : 'empty_tool_summary: injury section has no summary';
  const injuryResolved = normalizeInjurySummary(
    injurySection?.success === false ? '' : rawInjurySummary,
    injuryFallbackReason
  );
  const injurySummary = injuryResolved.text;
  const marketSummary = summaryFor('get_market_movement');
  const weatherSummary = summaryFor('get_environment_and_weather');
  const formSummary = summaryFor('get_matchup_fundamentals');
  return {
    eventId: manifest.game_id,
    sport: manifest.sport,
    postedLines: {
      details: `${manifest.pricing.selection} @ ${manifest.pricing.book_odds}`
    },
    boardData: { present: true, summary: manifest.pricing.selection },
    injurySummary,
    injuryStatus: {
      present: injuryResolved.state === 'available',
      uncertain: /\buncertain_questionable\b/i.test(injurySummary),
      state: injuryResolved.state,
      ...(injuryResolved.reason ? { reason: injuryResolved.reason } : {})
    },
    weatherSummary,
    weather: { indoor: manifest.flags.is_dome },
    marketSummary,
    formSummary,
    recentForm: { available: Boolean(formSummary) },
    toolsPulled: sections
      .filter((section) => section?.success !== false)
      .map((section) => normalizeToolName(String(section?.tool || '')))
      .filter(Boolean)
  };
}

export function buildGameEvidenceFactsFromMorningGame(
  game: SlateGame,
  pregameContext?: PregameLearningContext | null
): GameEvidenceFacts {
  const odds = game.oddsSnapshot;
  const weatherSnapshot = game.weatherSnapshot;
  const lineMovement = pregameContext?.lineMovement;
  const teamHistory = pregameContext?.teamHistory;
  const temperature = finiteOrNull(weatherSnapshot?.temperature);
  const condition =
    typeof weatherSnapshot?.displayValue === 'string' ? weatherSnapshot.displayValue : null;
  return {
    eventId: game.eventId,
    sport: game.sport,
    homeTeam: game.homeTeam,
    awayTeam: game.awayTeam,
    postedLines: odds
      ? {
          spread: finiteOrNull(odds.spread),
          total: finiteOrNull(odds.overUnder),
          homeMoneyLine: finiteOrNull(odds.homeMoneyLine),
          awayMoneyLine: finiteOrNull(odds.awayMoneyLine),
          details: odds.details ?? null
        }
      : null,
    boardData: {
      present: Boolean(
        odds &&
          (odds.spread != null ||
            odds.overUnder != null ||
            odds.homeMoneyLine != null ||
            odds.awayMoneyLine != null ||
            odds.details)
      ),
      summary: odds?.details ?? undefined
    },
    weather: weatherSnapshot
      ? {
          condition,
          tempF: temperature
        }
      : null,
    lineMovement: lineMovement
      ? {
          spreadDelta: lineMovement.spreadDelta,
          totalDelta: lineMovement.totalDelta,
          steamDirection: lineMovement.steamDirection,
          snapshotsCount: lineMovement.snapshotsCount
        }
      : null,
    injurySummary: formatInjuryUnknown('missing_injury_section: morning slate game has no injury read'),
    injuryStatus: {
      present: false,
      uncertain: false,
      state: 'unknown',
      reason: 'missing_injury_section: morning slate game has no injury read'
    },
    formSummary:
      teamHistory && teamHistory.sampleCount > 0
        ? teamHistory.recentNotes.join('; ')
        : undefined,
    recentForm: teamHistory
      ? { available: teamHistory.sampleCount > 0, sampleCount: teamHistory.sampleCount }
      : null
  };
}
