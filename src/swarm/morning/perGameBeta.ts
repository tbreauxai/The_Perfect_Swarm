import { Agent } from '../agent.ts';
import { ALL_PROVIDERS_EXHAUSTED_OUTCOME } from '../providers/limiter.ts';
import { SwarmContext } from '../context.ts';
import { buildCompactRunDiagnostics, buildSeatFallbackSummary, buildTimeoutSummaryLine, type SeatAttemptDiagnostic } from '../engine/runDiagnostics.ts';
import { RunSeatCallTracker } from '../engine/seatCallTracker.ts';
import type { Provider, ProviderCredential, SeatCallTracker } from '../types.ts';
import {
  PER_GAME_ANALYST_FALLBACKS,
  PER_GAME_ANALYST_MODEL,
  PER_GAME_ANALYST_PROVIDER,
  PER_GAME_CRITIC_FALLBACKS,
  PER_GAME_CRITIC_FALLBACK_MODEL,
  PER_GAME_CRITIC_MODEL,
  PER_GAME_CRITIC_PROVIDER
} from '../seatChainPolicy.ts';
export {
  PER_GAME_ANALYST_FALLBACKS,
  PER_GAME_ANALYST_MODEL,
  PER_GAME_ANALYST_PROVIDER,
  PER_GAME_CRITIC_FALLBACKS,
  PER_GAME_CRITIC_FALLBACK_MODEL,
  PER_GAME_CRITIC_MODEL,
  PER_GAME_CRITIC_PROVIDER
} from '../seatChainPolicy.ts';
import { estimateTokens } from '../telemetry.ts';
import {
  computeModelSnapshot,
  computeModelSnapshotV2,
  JUDGE_MANAGER_INSTRUCTION,
  JUDGE_MANAGER_INSTRUCTION_V2,
  JUDGE_MANAGER_INSTRUCTION_V2_FACTORS,
  parseAndValidateJudgeOutputV2,
  parseAndValidateJudgeOutputWithError,
  resolveJudgmentPickSide
} from './judgePrompt.ts';
import {
  fetchPregameLearningContext,
  querySupabase,
  recordFailedGameJudgment,
  recordValidationRejectedGameJudgment,
  upsertGameJudgment,
  upsertGameJudgmentV2,
  type PregameLearningContext,
  type SupabaseConfig
} from './supabase.ts';
import { buildMorningRecord } from './morningRecord.ts';
import { adaptContextEnvelope, type ValidatedEventContextRow } from './gameContext.ts';
import type {
  MorningNotRetriedGame,
  MorningSkippedGame,
  PerGameBetaGameReport,
  PerGameBetaSeatReport,
  PerGameBetaSummary,
  SlateGame
} from './types.ts';

export const MORNING_PER_GAME_BETA_ENV = 'MORNING_PER_GAME_BETA';
export const PER_GAME_ANALYST_ROLE = 'Per-Game Analyst';
export const PER_GAME_CRITIC_ROLE = 'Risk Critic';
/** One board pull for the whole morning, already done by runMorningSlate before this loop. */
export const PER_GAME_PAID_BOARD_PULLS = 1;

export function isMorningPerGameBetaEnabled(env: Record<string, string | undefined> = {}): boolean {
  const raw = String(env[MORNING_PER_GAME_BETA_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export interface PerGameContextRow {
  eventId: string;
  game: SlateGame;
  pregameContext: PregameLearningContext;
  contextSnapshot?: ValidatedEventContextRow | null;
  dossier: string;
}

export interface PerGameSeatRequest {
  seat: 'analyst' | 'critic';
  role: string;
  provider: Provider;
  model: string;
  fallbackModels: Array<{ provider: Provider; model: string }>;
  prompt: string;
  systemInstruction: string;
  env: Record<string, string | undefined>;
  context: SwarmContext;
  signal?: AbortSignal;
  /** Event id for the game in this request, used by timeout diagnostics. */
  gameId?: string;
  /** Run-scoped seat call tracker shared across games. */
  seatCallTracker?: SeatCallTracker;
}

export interface PerGameSeatResult {
  raw: unknown;
  provider: string;
  model: string;
  tokens?: number;
  durationMs?: number;
}

export interface PerGameBetaDeps {
  /** Test seam: replace the direct two-seat Agent calls. */
  runSeat?: (request: PerGameSeatRequest) => Promise<PerGameSeatResult>;
}

function emptyPregameContext(): PregameLearningContext {
  return { lineMovement: null, teamHistory: null, pickCorrectness: null, formattedBlock: '' };
}

function formatSnapshotInjury(item: any): string {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  const name = String(item.player_name ?? item.name ?? item.player ?? '').trim();
  if (!name) return '';
  const status = String(item.status ?? '').trim();
  const reason = String(item.reason ?? item.note ?? '').trim();
  const detail = status ? ` (${status}${reason ? `: ${reason}` : ''})` : reason ? ` (${reason})` : '';
  return `${name}${detail}`;
}

/** Renders the game_context_current snapshot for one game dossier. */
export function formatPerGameContextSnapshot(snapshot: ValidatedEventContextRow | null | undefined): string {
  if (!snapshot?.sections) return '';
  const sections = snapshot.sections as any;
  const gameSec = sections.game ?? {};
  const homeId = String(gameSec.home_team_id ?? '').trim();
  const awayId = String(gameSec.away_team_id ?? '').trim();
  const homeName = String(gameSec.home_team ?? '').trim().toLowerCase();
  const awayName = String(gameSec.away_team ?? '').trim().toLowerCase();
  const homeInjuries: string[] = [];
  const awayInjuries: string[] = [];
  for (const item of Array.isArray(sections.injuries) ? sections.injuries : []) {
    const text = formatSnapshotInjury(item);
    if (!text) continue;
    const teamId = String(item?.team_id ?? '').trim();
    const teamName = String(item?.team_name ?? item?.team ?? '').trim().toLowerCase();
    if (
      (homeId && teamId === homeId) ||
      (homeName && teamName && (teamName === homeName || teamName.includes(homeName) || homeName.includes(teamName)))
    ) {
      homeInjuries.push(text);
    } else if (
      (awayId && teamId === awayId) ||
      (awayName && teamName && (teamName === awayName || teamName.includes(awayName) || awayName.includes(teamName)))
    ) {
      awayInjuries.push(text);
    }
  }
  const ratings = sections.ratings && typeof sections.ratings === 'object' ? sections.ratings : null;
  const ratingHome = ratings ? (ratings.home ?? ratings.homeRating ?? ratings.home_rating ?? null) : null;
  const ratingAway = ratings ? (ratings.away ?? ratings.awayRating ?? ratings.away_rating ?? null) : null;
  const formItems = Array.isArray(sections.form) ? sections.form : [];
  const formSummary = (teamId: string, teamName: string): string => {
    const rows = formItems.filter((f: any) =>
      (teamId && String(f?.team_id ?? '') === teamId) ||
      (teamName && String(f?.team_name ?? '').trim().toLowerCase() === teamName)
    );
    if (rows.length === 0) return 'N/A';
    let wins = 0;
    let losses = 0;
    let marginSum = 0;
    let marginCount = 0;
    for (const r of rows) {
      const result = String(r?.result ?? '').toUpperCase();
      if (result === 'W') wins += 1;
      else if (result === 'L') losses += 1;
      const margin = Number(r?.margin);
      if (Number.isFinite(margin)) {
        marginSum += margin;
        marginCount += 1;
      }
    }
    const avg = marginCount > 0 ? (marginSum / marginCount).toFixed(2) : 'N/A';
    return `${wins}-${losses} (avgMargin ${avg})`;
  };
  const weather = sections.weather && typeof sections.weather === 'object' ? sections.weather : null;
  const oddsRows = Array.isArray(sections.odds) ? sections.odds : [];
  const odds = oddsRows.find((o: any) => String(o?.book ?? '').toLowerCase() === 'fanduel') ?? (oddsRows.length > 0 ? oddsRows[oddsRows.length - 1] : null);
  const lines = [
    `CONTEXT SNAPSHOT (game_context_current): status=${snapshot.status}${snapshot.observed_at ? ` observed_at=${snapshot.observed_at}` : ''}`,
    `CONTEXT INJURIES: home[${homeInjuries.join('; ') || 'none listed'}] away[${awayInjuries.join('; ') || 'none listed'}]`,
    `CONTEXT RATINGS: home=${ratingHome ?? 'N/A'} away=${ratingAway ?? 'N/A'}`,
    `CONTEXT FORM: home ${formSummary(homeId, homeName)}; away ${formSummary(awayId, awayName)}`,
    `CONTEXT WEATHER: ${weather ? `${weather.condition ?? 'N/A'}, tempC=${weather.temp_c ?? 'N/A'}, windKph=${weather.wind_kph ?? 'N/A'}, precipProb=${weather.precip_prob ?? 'N/A'}, dome=${weather.dome_closed ?? 'N/A'}` : 'N/A'}`,
    `CONTEXT ODDS: ${odds ? `book=${odds.book ?? 'N/A'}, spread_home=${odds.spread_home ?? 'N/A'}, spread_away=${odds.spread_away ?? 'N/A'}, total=${odds.total ?? 'N/A'}, ml_home=${odds.ml_home ?? 'N/A'}, ml_away=${odds.ml_away ?? 'N/A'}` : 'N/A'}`
  ];
  return lines.join('\n');
}

/** Formats only one game's dossier row. Never includes any other game from the slate. */
export function buildPerGameDossier(
  game: SlateGame,
  pregame: PregameLearningContext,
  contextSnapshot?: ValidatedEventContextRow | null
): string {
  const weather = game.weatherSnapshot?.displayValue
    ? `${game.weatherSnapshot.temperature ?? ''}F ${game.weatherSnapshot.displayValue}`
    : 'Indoor/Dome/N/A';
  const o = game.oddsSnapshot;
  const spreadHome = o?.spread != null && Number.isFinite(Number(o.spread)) ? Number(o.spread) : null;
  const marketMargin = spreadHome !== null ? -spreadHome : null;
  const odds = o
    ? [
        `details=${o.details ?? 'N/A'}`,
        `home_spread=${spreadHome ?? 'null'}`,
        `market_margin=${marketMargin ?? 'null'}`,
        `total=${o.overUnder ?? 'null'}`,
        `home_ml=${o.homeMoneyLine ?? 'null'}`,
        `away_ml=${o.awayMoneyLine ?? 'null'}`
      ].join(', ')
    : 'none posted';
  const contextBlock = formatPerGameContextSnapshot(contextSnapshot);
  const lines = [
    `[PER-GAME DOSSIER event=${game.eventId}]`,
    `MATCHUP: ${game.awayTeam} @ ${game.homeTeam}`,
    `HOME: ${game.homeTeam}`,
    `AWAY: ${game.awayTeam}`,
    `SPORT: ${game.sport} (${game.league})`,
    `COMMENCE: ${game.commenceTime}`,
    `WEATHER: ${weather}`,
    `MORNING ODDS: ${odds}`,
    ...(contextBlock ? [contextBlock] : []),
    pregame.formattedBlock?.trim() || 'SUPABASE HISTORY: none available'
  ];
  return lines.join('\n');
}

/** Maps one game_context_current row to the snapshot shape used by the dossier and morning record. */
export function buildContextSnapshotFromRow(rawRow: any): ValidatedEventContextRow | null {
  if (!rawRow || typeof rawRow !== 'object') return null;
  if (!rawRow.sections || typeof rawRow.sections !== 'object') return null;
  const adapted = adaptContextEnvelope(rawRow);
  if (!adapted || !adapted.sections || typeof adapted.sections !== 'object') return null;
  const adaptedSections = adapted.sections as Record<string, any>;
  const rawSections = rawRow.sections as Record<string, any>;
  const ratings = adaptedSections.ratings ?? rawSections.ratings;
  const sections: any = {
    game: adaptedSections.game ?? null,
    venue: adaptedSections.venue ?? null,
    form: Array.isArray(adaptedSections.form) ? adaptedSections.form : [],
    h2h: Array.isArray(adaptedSections.h2h) ? adaptedSections.h2h : [],
    injuries: Array.isArray(adaptedSections.injuries) ? adaptedSections.injuries : [],
    weather: adaptedSections.weather ?? null,
    odds: Array.isArray(adaptedSections.odds) ? adaptedSections.odds : [],
    ...(ratings !== undefined ? { ratings } : {})
  };
  const rawStatus = String(rawRow.status ?? '').toLowerCase();
  const status: ValidatedEventContextRow['status'] =
    rawStatus === 'ready' ? 'ready' : rawStatus === 'unavailable' || rawStatus === 'empty' ? 'unavailable' : 'partial';
  return {
    event_id: String(rawRow.event_id ?? ''),
    game_date: String(rawRow.game_date ?? ''),
    sport: String(rawRow.sport ?? ''),
    status,
    unavailable_reason: status === 'unavailable' ? ('sections_incomplete' as any) : null,
    snapshot_id: typeof rawRow.snapshot_id === 'string' ? rawRow.snapshot_id : null,
    content_hash: typeof rawRow.content_hash === 'string' ? rawRow.content_hash : null,
    version: rawRow.version != null ? String(rawRow.version) : null,
    schema_ver: 1,
    created_at: typeof rawRow.created_at === 'string' ? rawRow.created_at : null,
    observed_at: typeof rawRow.observed_at === 'string' ? rawRow.observed_at : null,
    decision_as_of: typeof rawRow.decision_as_of === 'string' ? rawRow.decision_as_of : null,
    sections,
    source_status: (adapted.source_status as any) ?? null,
    integrity_source: 'none',
    freshness_violations: [],
    available_sections: []
  };
}

/** Reads game_context_current for the slate once. Missing table or read failure never blocks judging. */
export async function fetchGameContextSnapshots(params: {
  games: SlateGame[];
  cfg: SupabaseConfig | null;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
}): Promise<Map<string, ValidatedEventContextRow>> {
  const out = new Map<string, ValidatedEventContextRow>();
  if (!params.cfg || params.games.length === 0) return out;
  const ids = Array.from(new Set(params.games.map((g) => g.eventId).filter(Boolean)));
  if (ids.length === 0) return out;
  try {
    const rows = await querySupabase(
      params.cfg,
      `game_context_current?event_id=in.(${ids.map((id) => encodeURIComponent(id)).join(',')})&select=*`,
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      params.fetchFn,
      params.signal
    );
    for (const row of Array.isArray(rows) ? rows : []) {
      const eventId = String(row?.event_id ?? '').trim();
      if (!eventId) continue;
      const snapshot = buildContextSnapshotFromRow(row);
      if (snapshot) out.set(eventId, snapshot);
    }
  } catch (err: any) {
    console.warn(`[Morning Per-Game Beta] game_context_current read failed: ${err?.message || err}`);
  }
  return out;
}

/**
 * Builds each game's context row once, before the game loop, from the already-fetched board
 * slate and Supabase reads. No board fetch and no odds pull happens here.
 */
export async function buildPerGameSlateContext(params: {
  games: SlateGame[];
  cfg: SupabaseConfig | null;
  fetchFn: typeof fetch;
  v2: boolean;
  signal?: AbortSignal;
}): Promise<Map<string, PerGameContextRow>> {
  const snapshotsByEvent = await fetchGameContextSnapshots({
    games: params.games,
    cfg: params.cfg,
    fetchFn: params.fetchFn,
    signal: params.signal
  });
  const entries = await Promise.all(
    params.games.map(async (game) => {
      let pregame = emptyPregameContext();
      if (params.cfg) {
        try {
          pregame = await fetchPregameLearningContext(
            params.cfg,
            game,
            params.fetchFn,
            params.v2,
            params.signal
          );
        } catch (err: any) {
          console.warn(`[Morning Per-Game Beta] context read failed event=${game.eventId}: ${err?.message || err}`);
        }
      }
      const contextSnapshot = snapshotsByEvent.get(game.eventId) ?? null;
      return [game.eventId, {
        eventId: game.eventId,
        game,
        pregameContext: pregame,
        contextSnapshot,
        dossier: buildPerGameDossier(game, pregame, contextSnapshot)
      }] as const;
    })
  );
  return new Map(entries);
}

export function buildPerGameAnalystPrompt(row: PerGameContextRow, opts: { v2: boolean; factors: boolean }): string {
  const contract = opts.v2
    ? (opts.factors ? JUDGE_MANAGER_INSTRUCTION_V2_FACTORS : JUDGE_MANAGER_INSTRUCTION_V2)
    : JUDGE_MANAGER_INSTRUCTION;
  const spreadHome = row.game.oddsSnapshot?.spread;
  const hasSpread = spreadHome != null && Number.isFinite(Number(spreadHome));
  const marketMargin = hasSpread ? -Number(spreadHome) : null;
  return [
    `You are the single per-game analyst for this one game only: ${row.game.awayTeam} @ ${row.game.homeTeam}.`,
    'Use only the dossier below. Do not assume or request any other slate game.',
    '',
    row.dossier,
    '',
    `SIGN CONVENTION: home team is ${row.game.homeTeam}; away team is ${row.game.awayTeam}. projMargin = home score minus away score (positive = home wins; negative = away wins).`,
    `Posted home spread is ${hasSpread ? spreadHome : 'null'}; market margin (home minus away) is ${marketMargin ?? 'null'}. fairSpread is home perspective: negative = home favored, and fairSpread = -projMargin.`,
    '',
    'JUDGMENT CONTRACT:',
    contract
  ].join('\n');
}

export function buildPerGameCriticPrompt(row: PerGameContextRow, analystOutput: unknown): string {
  let judgmentText = '';
  try {
    judgmentText = typeof analystOutput === 'string'
      ? analystOutput
      : JSON.stringify(analystOutput ?? null);
  } catch {
    judgmentText = String(analystOutput ?? '');
  }
  return [
    `You are the single per-game risk critic for this one game only: ${row.game.awayTeam} @ ${row.game.homeTeam}.`,
    'Audit the analyst judgment against the dossier below. Use only this game dossier.',
    'Output STRICT JSON ONLY, one object: {"agreed":true|false,"reason":"short reason"}.',
    '',
    row.dossier,
    '',
    'ANALYST JUDGMENT:',
    judgmentText
  ].join('\n');
}

const ANALYST_SYSTEM = `${PER_GAME_ANALYST_ROLE}: judge exactly one game from its own dossier. Output strict JSON only, no markdown.`;
const CRITIC_SYSTEM = `${PER_GAME_CRITIC_ROLE}: audit one game analyst judgment against its own dossier. Thinking stays ON. Output strict JSON only: {"agreed":boolean,"reason":string}.`;

function asRecord(raw: unknown): Record<string, any> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/```(?:json)?/gi, '').trim();
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parseCriticVerdict(raw: unknown): { agreed: boolean; reason: string } {
  const obj = asRecord(raw);
  if (!obj) return { agreed: false, reason: 'critic output was not a JSON object' };
  const agreed = obj.agreed === true || obj.approved === true || obj.criticApproved === true;
  const reason = String(obj.reason ?? obj.notes ?? obj.summary ?? '').trim().slice(0, 500);
  return { agreed, reason };
}

function providerLabel(provider: string, model: string): string {
  return `${provider}/${model}`;
}

function lastCompletedSeat(context: SwarmContext, fallbackProvider: string, fallbackModel: string): { provider: string; model: string } {
  const completed = [...context.events].reverse().find((e) => String(e.action || '').startsWith('Completed execution'));
  if (completed?.modelName) {
    const [providerPart, ...modelParts] = completed.modelName.split(' / ');
    const provider = (providerPart || fallbackProvider).trim();
    const model = (modelParts.join(' / ') || fallbackModel).trim();
    if (provider) return { provider, model };
  }
  return { provider: fallbackProvider, model: fallbackModel };
}

function lastFailedSeat(context: SwarmContext, fallbackProvider: string, fallbackModel: string): { provider: string; model: string } {
  const failed = [...context.events].reverse().find((e) => String(e.action || '') === 'Failed execution');
  if (failed?.modelName) {
    const [providerPart, ...modelParts] = failed.modelName.split(' / ');
    const provider = (providerPart || fallbackProvider).trim();
    const model = (modelParts.join(' / ') || fallbackModel).trim();
    if (provider) return { provider, model };
  }
  return { provider: fallbackProvider, model: fallbackModel };
}

function providerApiKey(provider: string, env: Record<string, string | undefined>): string {
  const p = String(provider || '').trim().toLowerCase();
  if (p === 'gemini') return String(env.GEMINI_API_KEY || '').trim();
  if (p === 'nvidia') return String(env.NVIDIA_API_KEY || '').trim();
  if (p === 'groq') return String(env.GROQ_API_KEY || '').trim();
  if (p === 'openrouter') return String(env.OPENROUTER_API_KEY || '').trim();
  if (p === 'cohere') return String(env.COHERE_API_KEY || '').trim();
  if (p === 'cloudflare') {
    return String(env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_WORKERS_AI_TOKEN || '').trim();
  }
  return '';
}

async function defaultRunSeat(request: PerGameSeatRequest): Promise<PerGameSeatResult> {
  const target = { provider: request.provider, model: request.model };
  const apiKey = providerApiKey(target.provider, request.env);
  if (!apiKey) {
    const err: any = new Error(`provider_cap_blocked: missing API key for ${target.provider} (${target.model}) on ${request.seat}`);
    err.providerUsed = providerLabel(target.provider, target.model);
    err.blockedProvider = target.provider;
    throw err;
  }

  const fallbacks: ProviderCredential[] = [];
  for (const fb of request.fallbackModels) {
    if (fb.provider === target.provider && fb.model === target.model) continue;
    const fbKey = providerApiKey(fb.provider, request.env);
    if (fbKey) fallbacks.push({ provider: fb.provider, modelName: fb.model, apiKey: fbKey });
  }
  const agent = new Agent(
    request.role,
    target.model,
    target.provider,
    apiKey,
    undefined,
    fallbacks,
    undefined,
    request.seat,
    undefined
  );
  agent.preserveFallbackOrder = true;
  agent.setSystemInstruction(request.systemInstruction);
  const startedAt = Date.now();
  try {
    const raw = await agent.run(request.prompt, request.context, {
      responseMimeType: 'application/json',
      signal: request.signal,
      bypassCache: true,
      ...(request.gameId ? { attemptGameId: request.gameId } : {}),
      ...(request.seatCallTracker ? { seatCallTracker: request.seatCallTracker } : {})
    });
    const used = lastCompletedSeat(request.context, target.provider, target.model);
    const durationMs = Date.now() - startedAt;
    const tokens = estimateTokens(`${request.systemInstruction}\n${request.prompt}`) +
      estimateTokens(typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''));
    return { raw, provider: used.provider, model: used.model, tokens, durationMs };
  } catch (err: any) {
    const failed = lastFailedSeat(request.context, target.provider, target.model);
    if (err && typeof err === 'object') {
      err.providerUsed = providerLabel(failed.provider, failed.model);
    }
    throw err;
  }
}

const QUOTA_CAP_PATTERN = /daily[_ ]cap|daily cap|quota|RESOURCE_EXHAUSTED|free[-_ ]models?[-_ ]per[-_ ]day|billing|credit|insufficient/i;
const AUTH_KEY_PATTERN = /missing_provider_key|provider_cap_blocked|invalid api key|api key not valid|api key.*(?:missing|invalid)|missing.*api key|unauthori[sz]ed|authentication|\b401\b|\b403\b/i;
const TIMEOUT_PATTERN = /timed out|timeout|\[TIMEOUT\]|AbortError/i;

export interface ProviderWideBlockInfo {
  blocked: boolean;
  provider: string;
  reason: string;
}

/**
 * A run stops only on a provider-wide block: a quota cap reached on every provider in the seat's
 * chain, or an auth/key failure. A timeout, a single-game 429, or malformed output is not a block.
 */
export function providerWideBlockFromError(
  err: any,
  failure: { reason?: string; providerUsed?: string; stage?: string } = {}
): ProviderWideBlockInfo | null {
  const errMsg = String(err?.message || failure.reason || err || '');
  const providerUsed = String(err?.providerUsed || failure.providerUsed || '');
  const fallbackProvider = providerUsed.split('/')[0] || 'unknown';
  if (err?.blockedProvider || /provider_cap_blocked|missing_provider_key/i.test(errMsg)) {
    const provider = err?.blockedProvider
      ? String(err.blockedProvider)
      : blockedProviderFromError(err, fallbackProvider);
    return { blocked: true, provider, reason: errMsg };
  }
  if (AUTH_KEY_PATTERN.test(errMsg) && !TIMEOUT_PATTERN.test(errMsg)) {
    return { blocked: true, provider: blockedProviderFromError(err, fallbackProvider), reason: errMsg };
  }
  const exhausted =
    err?.outcome === ALL_PROVIDERS_EXHAUSTED_OUTCOME ||
    /all_providers_exhausted|ALL_PROVIDERS_EXHAUSTED|provider chain exhausted/i.test(errMsg);
  if (exhausted) {
    const failures = Array.isArray(err?.providerFailures) ? err.providerFailures : [];
    const reasons: string[] = failures.length > 0
      ? failures.map((f: any) => String(f?.reason || f?.message || ''))
      : [errMsg];
    const everyProviderQuotaOrAuth =
      reasons.length > 0 &&
      reasons.every((r) => !TIMEOUT_PATTERN.test(r) && (QUOTA_CAP_PATTERN.test(r) || AUTH_KEY_PATTERN.test(r)));
    if (everyProviderQuotaOrAuth) {
      return { blocked: true, provider: blockedProviderFromError(err, fallbackProvider), reason: errMsg };
    }
  }
  if (
    QUOTA_CAP_PATTERN.test(errMsg) &&
    /all providers|every provider|provider chain|chain exhausted|all_providers_exhausted/i.test(errMsg) &&
    !TIMEOUT_PATTERN.test(errMsg)
  ) {
    return { blocked: true, provider: blockedProviderFromError(err, fallbackProvider), reason: errMsg };
  }
  return null;
}

function blockedProviderFromError(err: any, fallbackProvider: string): string {
  if (err?.blockedProvider) return String(err.blockedProvider);
  const msg = String(err?.message || err || '');
  if (/GEMINI|gemini/i.test(msg)) return 'gemini';
  if (/NVIDIA|nvidia/i.test(msg)) return 'nvidia';
  if (err?.providerUsed) return String(err.providerUsed).split('/')[0] || fallbackProvider;
  return fallbackProvider;
}

export interface RunPerGameBetaParams {
  /** preserveOnFailure: a failed replacement must leave the existing judgment row untouched. */
  games: Array<{ game: SlateGame; isReplace: boolean; preserveOnFailure?: boolean }>;
  cfg: SupabaseConfig | null;
  v2: boolean;
  factors: boolean;
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
  deps?: PerGameBetaDeps;
  /** 0 for resume mode from the saved board; 1 for a normal morning run. */
  paidBoardPulls?: number;
  resume?: boolean;
  notRetried?: MorningNotRetriedGame[];
}

export interface RunPerGameBetaOutcome {
  judged: number;
  replaced: number;
  skippedGames: MorningSkippedGame[];
  errors: Array<{ eventId: string; error: string }>;
  summary: PerGameBetaSummary;
}

export async function runMorningPerGameBeta(params: RunPerGameBetaParams): Promise<RunPerGameBetaOutcome> {
  const now = params.now ?? Date.now;
  const runStartedAt = now();
  const { games: gameEntries, cfg, v2, factors, env, fetchFn, signal } = params;
  const runSeat = params.deps?.runSeat ?? defaultRunSeat;
  const skippedGames: MorningSkippedGame[] = [];
  const errors: Array<{ eventId: string; error: string }> = [];
  const reports: PerGameBetaGameReport[] = [];
  const providersAnswered = new Set<string>();
  const seatAttempts: SeatAttemptDiagnostic[] = [];
  const seatCallTracker = new RunSeatCallTracker();

  const collectSeatAttempts = (
    context: SwarmContext,
    seat: 'analyst' | 'critic',
    role: string,
    report?: PerGameBetaSeatReport,
    configuredModel?: string
  ) => {
    const events = Array.isArray(context.events) ? context.events : [];
    if (events.some((e) => e.action === 'Seat Attempt')) {
      seatAttempts.push(...buildCompactRunDiagnostics({ events, totalMs: 0 }).seatAttempts);
      return;
    }
    if (!report) return;
    const fallback = Boolean(configuredModel) && report.model !== configuredModel;
    seatAttempts.push({
      seat,
      role,
      provider: report.provider,
      model: report.model,
      attempt: 1,
      outcome: 'success',
      elapsedMs: report.durationMs,
      failover: fallback,
      ...(fallback ? { reason: 'fallback_model' } : {}),
      totalTokens: report.tokens
    });
  };

  // Build every game's dossier row once, before the loop. No board pull here.
  const contextByEvent = await buildPerGameSlateContext({
    games: gameEntries.map((entry) => entry.game),
    cfg,
    fetchFn,
    v2,
    signal
  });

  let finished = 0;
  let failed = 0;
  let notRun = 0;
  let judged = 0;
  let replaced = 0;
  let skipped = 0;
  let status: PerGameBetaSummary['status'] = 'ok';
  let blockedProvider: string | undefined;
  let stopReason: string | undefined;

  const persistFailure = async (
    game: SlateGame,
    failure: Record<string, any>,
    durationMs: number,
    startedAt: number,
    preserveExisting: boolean = false
  ) => {
    if (preserveExisting) {
      console.warn(`[Morning Per-Game Beta] kept existing judgment row event=${game.eventId}; replacement failed`);
      return;
    }
    if (!cfg) return;
    try {
      await recordFailedGameJudgment(cfg, game, failure, fetchFn, signal, v2);
    } catch (persistErr: any) {
      console.error(`[Morning Per-Game Beta] failed to record failure event=${game.eventId}: ${persistErr?.message || persistErr}`);
      errors.push({ eventId: game.eventId, error: `failure_record_failed: ${persistErr?.message || persistErr}` });
    }
  };

  for (let index = 0; index < gameEntries.length; index++) {
    if (signal?.aborted) {
      for (const rest of gameEntries.slice(index)) {
        skipped += 1;
        skippedGames.push({ eventId: rest.game.eventId, reason: 'run_deadline_exceeded' });
        reports.push({
          eventId: rest.game.eventId,
          matchup: `${rest.game.awayTeam} @ ${rest.game.homeTeam}`,
          status: 'skipped',
          providerUsed: 'none',
          providers: [],
          tokens: 0,
          durationMs: 0,
          criticAgreed: null,
          reason: 'run_deadline_exceeded'
        });
      }
      break;
    }

    const { game, isReplace, preserveOnFailure } = gameEntries[index]!;
    const row = contextByEvent.get(game.eventId);
    if (!row) {
      failed += 1;
      const reason = 'context_row_missing';
      errors.push({ eventId: game.eventId, error: reason });
      skippedGames.push({ eventId: game.eventId, reason: 'judge_error' });
      reports.push({
        eventId: game.eventId,
        matchup: `${game.awayTeam} @ ${game.homeTeam}`,
        status: 'failed',
        providerUsed: 'none',
        providers: [],
        tokens: 0,
        durationMs: 0,
        criticAgreed: null,
        reason,
        stage: 'analyst',
        lastProviderAnswered: null
      });
      continue;
    }

    const gameStartedAt = now();
    let analyst: PerGameSeatResult | null = null;
    let critic: PerGameSeatResult | null = null;
    let analystReport: PerGameBetaSeatReport | undefined;
    let criticReport: PerGameBetaSeatReport | undefined;
    let criticAgreed: boolean | null = null;
    let criticReason: string | null = null;
    let lastProviderAnswered: string | null = null;
    let failureStage: PerGameBetaGameReport['stage'] | undefined;
    let failureReason = '';
    let failureProvider = '';
    let failureError: any = null;

    // Fresh context for every game. Analyst and critic share only this game's row.
    const analystPrompt = buildPerGameAnalystPrompt(row, { v2, factors });
    const runAnalystAttempt = (context: SwarmContext) => runSeat({
      seat: 'analyst',
      role: PER_GAME_ANALYST_ROLE,
      provider: PER_GAME_ANALYST_PROVIDER,
      model: PER_GAME_ANALYST_MODEL,
      fallbackModels: PER_GAME_ANALYST_FALLBACKS.map((fb) => ({ provider: fb.provider, model: fb.modelName })),
      prompt: analystPrompt,
      systemInstruction: ANALYST_SYSTEM,
      env,
      context,
      signal,
      gameId: game.eventId,
      seatCallTracker
    });
    const applyAnalystResult = (result: PerGameSeatResult) => {
      analyst = result;
      const analystProvider = result.provider || PER_GAME_ANALYST_PROVIDER;
      const analystModel = result.model || PER_GAME_ANALYST_MODEL;
      lastProviderAnswered = providerLabel(analystProvider, analystModel);
      providersAnswered.add(analystProvider);
      analystReport = {
        seat: 'analyst',
        provider: analystProvider,
        model: analystModel,
        tokens: (analystReport?.tokens ?? 0) + (result.tokens ?? 0),
        durationMs: (analystReport?.durationMs ?? 0) + (result.durationMs ?? 0)
      };
    };
    const analystContext = new SwarmContext();
    let analystAttempts = 1;
    try {
      applyAnalystResult(await runAnalystAttempt(analystContext));
    } catch (err: any) {
      failureStage = 'analyst';
      failureReason = String(err?.message || err || 'analyst failed');
      failureProvider = String(err?.providerUsed || providerLabel(PER_GAME_ANALYST_PROVIDER, PER_GAME_ANALYST_MODEL));
      failureError = err;
      lastProviderAnswered = lastProviderAnswered ?? failureProvider;
    }
    collectSeatAttempts(analystContext, 'analyst', PER_GAME_ANALYST_ROLE, analystReport, PER_GAME_ANALYST_MODEL);

    const parseAnalystRaw = (raw: unknown): any => {
      if (v2) {
        const parsedV2 = parseAndValidateJudgeOutputV2(raw, game, { factors });
        if (parsedV2.ok === false) {
          const f = parsedV2 as { reason: string; detail?: string };
          throw new Error(`analyst_invalid: ${f.reason}${f.detail ? `: ${f.detail}` : ''}`);
        }
        return (parsedV2 as { judgment: any }).judgment;
      }
      const detailed = parseAndValidateJudgeOutputWithError(
        raw,
        game.homeTeam,
        game.awayTeam,
        game.sport,
        null,
        { spread: game.oddsSnapshot?.spread ?? null, total: game.oddsSnapshot?.overUnder ?? null }
      );
      if (!detailed.output) {
        throw new Error(`analyst_invalid: ${detailed.error || 'judge output malformed'}`);
      }
      return detailed.output;
    };

    let judgment: any = null;
    let validationRejectedFailure: Record<string, any> | null = null;
    if (!failureStage) {
      try {
        judgment = parseAnalystRaw(analyst!.raw);
      } catch (err: any) {
        const validationReason = String(err?.message || err || 'analyst output invalid');
        if (!/^analyst_invalid:/i.test(validationReason)) {
          failureStage = 'analyst';
          failureReason = validationReason;
          failureProvider = lastProviderAnswered || providerLabel(PER_GAME_ANALYST_PROVIDER, PER_GAME_ANALYST_MODEL);
        } else {
          // A validation rejection retries the same analyst seat once; caps and thinking settings stay unchanged.
          console.warn(`[Morning Per-Game Beta] analyst validation failed event=${game.eventId}: ${validationReason}; retrying once`);
          const retryContext = new SwarmContext();
          analystAttempts = 2;
          let retryAnalyst: PerGameSeatResult | null = null;
          try {
            retryAnalyst = await runAnalystAttempt(retryContext);
            applyAnalystResult(retryAnalyst);
          } catch (retryErr: any) {
            failureStage = 'analyst';
            failureReason = String(retryErr?.message || retryErr || 'analyst failed');
            failureProvider = String(retryErr?.providerUsed || lastProviderAnswered || providerLabel(PER_GAME_ANALYST_PROVIDER, PER_GAME_ANALYST_MODEL));
            failureError = retryErr;
            lastProviderAnswered = lastProviderAnswered ?? failureProvider;
          }
          collectSeatAttempts(retryContext, 'analyst', PER_GAME_ANALYST_ROLE, analystReport, PER_GAME_ANALYST_MODEL);
          if (!failureStage && retryAnalyst) {
            try {
              judgment = parseAnalystRaw(retryAnalyst.raw);
            } catch (retryValidationErr: any) {
              const retryValidationReason = String(retryValidationErr?.message || retryValidationErr || 'analyst output invalid');
              failureReason = retryValidationReason;
              failureProvider = lastProviderAnswered || providerLabel(PER_GAME_ANALYST_PROVIDER, PER_GAME_ANALYST_MODEL);
              if (v2) {
                validationRejectedFailure = {
                  reason: retryValidationReason,
                  stage: 'analyst',
                  validation_flag: 'validation_failed',
                  attempts: analystAttempts,
                  last_provider_answered: lastProviderAnswered,
                  provider_used: failureProvider,
                  tokens: analystReport?.tokens ?? 0,
                  duration_ms: Math.max(0, now() - gameStartedAt)
                };
              } else {
                failureStage = 'analyst';
              }
            }
          }
        }
      }
    }

    if (!failureStage && !validationRejectedFailure) {
      const criticContext = new SwarmContext();
      const criticPrompt = buildPerGameCriticPrompt(row, analyst!.raw);
      try {
        critic = await runSeat({
          seat: 'critic',
          role: PER_GAME_CRITIC_ROLE,
          provider: PER_GAME_CRITIC_PROVIDER,
          model: PER_GAME_CRITIC_MODEL,
          fallbackModels: PER_GAME_CRITIC_FALLBACKS.map((fb) => ({ provider: fb.provider, model: fb.modelName })),
          prompt: criticPrompt,
          systemInstruction: CRITIC_SYSTEM,
          env,
          context: criticContext,
          signal,
          gameId: game.eventId,
          seatCallTracker
        });
        const criticProvider = critic.provider || PER_GAME_CRITIC_PROVIDER;
        const criticModel = critic.model || PER_GAME_CRITIC_MODEL;
        lastProviderAnswered = providerLabel(criticProvider, criticModel);
        providersAnswered.add(criticProvider);
        criticReport = {
          seat: 'critic',
          provider: criticProvider,
          model: criticModel,
          tokens: critic.tokens ?? 0,
          durationMs: critic.durationMs ?? 0
        };
        const verdict = parseCriticVerdict(critic.raw);
        criticAgreed = verdict.agreed;
        criticReason = verdict.reason;
      } catch (err: any) {
        // The critic is advisory: a timeout or error never discards the valid analyst judgment.
        const msg = String(err?.message || err || 'critic failed');
        criticAgreed = null;
        criticReason = `critic_unavailable: ${msg}`.slice(0, 500);
        console.warn(`[Morning Per-Game Beta] critic unavailable event=${game.eventId}; keeping analyst judgment: ${msg}`);
      }
      collectSeatAttempts(criticContext, 'critic', PER_GAME_CRITIC_ROLE, criticReport, PER_GAME_CRITIC_MODEL);
    }

    const durationMs = Math.max(0, now() - gameStartedAt);
    if (validationRejectedFailure) {
      failed += 1;
      const providerUsed = failureProvider || lastProviderAnswered || 'none';
      validationRejectedFailure.tokens = (analystReport?.tokens ?? 0) + (criticReport?.tokens ?? 0);
      validationRejectedFailure.duration_ms = durationMs;
      errors.push({ eventId: game.eventId, error: `analyst_failed: ${failureReason}` });
      skippedGames.push({ eventId: game.eventId, reason: 'judge_error' });
      if (preserveOnFailure === true) {
        console.warn(`[Morning Per-Game Beta] kept existing judgment row event=${game.eventId}; validation rejection not written for replacement`);
      } else if (cfg) {
        try {
          await recordValidationRejectedGameJudgment(cfg, game, validationRejectedFailure, fetchFn, signal);
        } catch (persistErr: any) {
          console.error(`[Morning Per-Game Beta] failed to record validation rejection event=${game.eventId}: ${persistErr?.message || persistErr}`);
          errors.push({ eventId: game.eventId, error: `failure_record_failed: ${persistErr?.message || persistErr}` });
        }
      }
      reports.push({
        eventId: game.eventId,
        matchup: `${game.awayTeam} @ ${game.homeTeam}`,
        status: 'failed',
        providerUsed,
        providers: [providerUsed],
        tokens: validationRejectedFailure.tokens,
        durationMs,
        criticAgreed,
        ...(analystReport ? { analyst: analystReport } : {}),
        reason: failureReason,
        stage: 'analyst',
        lastProviderAnswered
      });
      continue;
    }
    if (failureStage) {
      failed += 1;
      const providerUsed = failureProvider || lastProviderAnswered || 'none';
      const errorEntry = `${failureStage}_failed: ${failureReason}`;
      errors.push({ eventId: game.eventId, error: errorEntry });
      skippedGames.push({ eventId: game.eventId, reason: 'judge_error' });
      const failureRecord = {
        reason: failureReason,
        stage: failureStage,
        attempts: analystAttempts,
        last_provider_answered: lastProviderAnswered,
        provider_used: providerUsed,
        tokens: (analystReport?.tokens ?? 0) + (criticReport?.tokens ?? 0),
        duration_ms: durationMs
      };
      await persistFailure(game, failureRecord, durationMs, gameStartedAt, preserveOnFailure === true);
      reports.push({
        eventId: game.eventId,
        matchup: `${game.awayTeam} @ ${game.homeTeam}`,
        status: 'failed',
        providerUsed,
        providers: [providerUsed],
        tokens: failureRecord.tokens,
        durationMs,
        criticAgreed,
        ...(analystReport ? { analyst: analystReport } : {}),
        ...(criticReport ? { critic: criticReport } : {}),
        reason: failureReason,
        stage: failureStage,
        lastProviderAnswered
      });
      const blockInfo = providerWideBlockFromError(failureError, {
        reason: failureReason,
        providerUsed,
        stage: failureStage
      });
      if (blockInfo?.blocked) {
        status = 'blocked';
        blockedProvider = blockInfo.provider || failureProvider.split('/')[0] || 'unknown';
        stopReason = failureReason;
        for (const rest of gameEntries.slice(index + 1)) {
          skipped += 1;
          notRun += 1;
          const notRunReason = `provider_cap_blocked: ${blockedProvider}`;
          await persistFailure(rest.game, {
            status: 'not_run',
            reason: notRunReason,
            stage: failureStage,
            attempts: 0,
            last_provider_answered: lastProviderAnswered,
            provider_used: 'none',
            tokens: 0,
            duration_ms: 0,
            ...(stopReason ? { stop_reason: stopReason } : {})
          }, 0, now(), rest.preserveOnFailure === true);
          skippedGames.push({
            eventId: rest.game.eventId,
            reason: 'not_run',
            ...(stopReason ? { stopReason } : {})
          });
          reports.push({
            eventId: rest.game.eventId,
            matchup: `${rest.game.awayTeam} @ ${rest.game.homeTeam}`,
            status: 'not_run',
            providerUsed: 'none',
            providers: [],
            tokens: 0,
            durationMs: 0,
            criticAgreed: null,
            reason: notRunReason,
            ...(stopReason ? { stopReason } : {})
          });
        }
        break;
      }
      continue;
    }

    const tokens = (analystReport?.tokens ?? 0) + (criticReport?.tokens ?? 0);
    const providers = [analystReport?.provider, criticReport?.provider].filter((p): p is string => Boolean(p));
    const providerUsed = [analystReport, criticReport]
      .filter((s): s is PerGameBetaSeatReport => Boolean(s))
      .map((s) => providerLabel(s.provider, s.model))
      .join(' -> ');

    const betaSeatMetadata = {
      analyst: analystReport,
      critic: criticReport,
      critic_agreed: criticAgreed,
      critic_reason: criticReason,
      tokens,
      duration_ms: durationMs
    };

    let snapshot: Record<string, any>;
    if (v2) {
      const analystSide = judgment.side === 'home' || judgment.side === 'away' ? judgment.side : null;
      snapshot = computeModelSnapshotV2(
        judgment,
        [PER_GAME_ANALYST_ROLE, PER_GAME_CRITIC_ROLE],
        analystSide ? { [PER_GAME_ANALYST_ROLE]: analystSide } : {}
      );
      snapshot.per_game_beta = { status: 'finished', ...betaSeatMetadata };
    } else {
      const side = resolveJudgmentPickSide({
        ...judgment,
        home_team: game.homeTeam,
        away_team: game.awayTeam
      });
      snapshot = computeModelSnapshot(
        game,
        judgment.winProbHome,
        judgment,
        [PER_GAME_ANALYST_ROLE, PER_GAME_CRITIC_ROLE],
        side === 'home' || side === 'away' ? { [PER_GAME_ANALYST_ROLE]: side } : {}
      );
      snapshot.per_game_beta = { status: 'finished', ...betaSeatMetadata };
    }

    snapshot.morning_record = buildMorningRecord({
      game,
      judgment,
      pregame: row.pregameContext,
      contextSnapshot: row.contextSnapshot ?? null,
      critic: { agreed: criticAgreed, reason: criticReason }
    });

    try {
      if (cfg) {
        if (v2) {
          await upsertGameJudgmentV2(cfg, game, judgment, snapshot, null, fetchFn, [], signal, { includeMarketFields: true });
        } else {
          await upsertGameJudgment(cfg, game, judgment, snapshot, fetchFn, signal);
        }
      }
      finished += 1;
      if (isReplace) replaced += 1;
      else judged += 1;
      reports.push({
        eventId: game.eventId,
        matchup: `${game.awayTeam} @ ${game.homeTeam}`,
        status: 'finished',
        providerUsed,
        providers,
        tokens,
        durationMs,
        criticAgreed,
        analyst: analystReport,
        critic: criticReport,
        lastProviderAnswered
      });
    } catch (err: any) {
      failed += 1;
      failureStage = 'persist';
      failureReason = String(err?.message || err || 'judgment persist failed');
      const errorEntry = `persist_failed: ${failureReason}`;
      errors.push({ eventId: game.eventId, error: errorEntry });
      skippedGames.push({ eventId: game.eventId, reason: 'judge_error' });
      await persistFailure(game, {
        reason: failureReason,
        stage: 'persist',
        last_provider_answered: lastProviderAnswered,
        provider_used: providerUsed,
        tokens,
        duration_ms: durationMs
      }, durationMs, gameStartedAt, preserveOnFailure === true);
      reports.push({
        eventId: game.eventId,
        matchup: `${game.awayTeam} @ ${game.homeTeam}`,
        status: 'failed',
        providerUsed,
        providers,
        tokens,
        durationMs,
        criticAgreed,
        analyst: analystReport,
        critic: criticReport,
        reason: failureReason,
        stage: 'persist',
        lastProviderAnswered
      });
    }
  }

  const summary: PerGameBetaSummary = {
    enabled: true,
    status,
    gamesTotal: gameEntries.length,
    finished,
    failed,
    skipped,
    notRun,
    providersAnswered: Array.from(providersAnswered),
    paidBoardPulls: params.paidBoardPulls ?? PER_GAME_PAID_BOARD_PULLS,
    wallTimeMs: Math.max(0, now() - runStartedAt),
    ...(params.resume ? { resume: true } : {}),
    ...(params.notRetried ? { notRetried: params.notRetried } : {}),
    timeoutSummary: buildTimeoutSummaryLine(seatAttempts),
    fallbackSummary: buildSeatFallbackSummary({ seatAttempts }),
    ...(blockedProvider ? { blockedProvider } : {}),
    ...(stopReason ? { stopReason } : {}),
    games: reports
  };

  return { judged, replaced, skippedGames, errors, summary };
}

export function formatPerGameBetaSummary(summary: PerGameBetaSummary): string {
  const fallbackText = Object.values(summary.fallbackSummary || {})
    .map((s) => {
      const reasons = Object.entries(s.reasons).map(([reason, count]) => `${reason}:${count}`).join(',');
      return `${s.seat}:${s.failovers}/${s.attempts}${reasons ? `(${reasons})` : ''}`;
    })
    .join(';') || 'none';
  const baseLine = `[Morning Per-Game Beta] total=${summary.gamesTotal} finished=${summary.finished} failed=${summary.failed} skipped=${summary.skipped} notRun=${summary.notRun}${summary.resume ? ' resume=true' : ''} providers=${summary.providersAnswered.join(',') || 'none'} fallbacks=${fallbackText} paidBoardPulls=${summary.paidBoardPulls} wallTimeMs=${summary.wallTimeMs} status=${summary.status}${summary.blockedProvider ? ` blockedProvider=${summary.blockedProvider}` : ''}`;
  return summary.timeoutSummary ? `${baseLine}\n${summary.timeoutSummary}` : baseLine;
}
