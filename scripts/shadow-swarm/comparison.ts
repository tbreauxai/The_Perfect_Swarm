import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  americanToDecimal,
  dateDirFor,
  type ShadowLockedPick,
  type ShadowPickLeg,
} from './daily.ts';
import type { ProbabilityCalibrationResult } from '../../src/swarm/feedback/probabilityCalibration.ts';
import type { EngineVetoSkippedCheck } from './engineVeto.ts';

export type ComparisonStatus =
  | 'compared'
  | 'skipped_no_actual_swarm_bet'
  | 'skipped_shadow_no_play'
  | 'skipped_lookup_error';

export interface ActualSwarmLeg {
  side: string | null;
  market: string | null;
  line: number | null;
  oddsAmerican: number | null;
  eventId: string | null;
  matchup: string | null;
  awayTeam: string | null;
  homeTeam: string | null;
}

export interface ActualSwarmPick {
  found: true;
  sourceTable: 'bets' | 'ai_recommendations';
  sourceRecordId: string;
  recommendationId: string | null;
  betId: string | null;
  workflowId: string | null;
  createdAt: string | null;
  aiModel: string | null;
  status: string | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
  stakeUnits: number | null;
  confidence: number | null;
  reasoning: string | null;
  dataIgnored: string[];
  missingData: string[];
  legs: ActualSwarmLeg[];
}

export interface MatchedLegPair {
  shadowRowId: string;
  shadowOptionText: string;
  actualIndex: number;
  actualLabel: string;
  eventId: string | null;
  market: string | null;
  line: number | null;
  matchBasis: string;
  skippedChecks?: EngineVetoSkippedCheck[];
}

export interface ShadowComparison {
  tool: 'shadow-swarm-daily-comparison';
  schemaVersion: 1;
  date: string;
  pickId: string;
  generatedAt: string;
  status: ComparisonStatus;
  skipReason?: string;
  actualSwarmRan: boolean | null;
  lookup: {
    mode: 'bet_id' | 'auto';
    requestedBetId: string | null;
    sourceTable: 'bets' | 'ai_recommendations' | null;
    candidatesChecked: number;
    duplicatesConsidered: number;
    note: string;
  };
  shadowPick: {
    status: 'locked' | 'no_play';
    noPlayReason?: string;
    confidence: number;
    confidenceSource: string;
    winProbability: number | null;
    winProbabilitySource: string | null;
    probabilityCalibration: ProbabilityCalibrationResult | null;
    stakeUnits: number;
    parlayAmericanOdds: number | null;
    parlayDecimalOdds: number | null;
    reasoning: string;
    legs: Array<{
      rowId: string;
      eventId: string | null;
      matchup: string | null;
      optionText: string;
      market: string | null;
      selection: string | null;
      line: number | null;
      oddsAmerican: number | null;
      pickReason: string | null;
      skippedChecks?: EngineVetoSkippedCheck[];
    }>;
    lessonCitations: string[];
  };
  actualSwarm: ActualSwarmPick | null;
  legComparison: {
    sameLegs: MatchedLegPair[];
    shadowOnly: Array<{
      rowId: string;
      optionText: string;
      eventId: string | null;
      market: string | null;
      line: number | null;
      skippedChecks?: EngineVetoSkippedCheck[];
    }>;
    actualOnly: Array<{
      actualIndex: number;
      label: string;
      eventId: string | null;
      market: string | null;
      line: number | null;
    }>;
    sameCount: number;
    shadowOnlyCount: number;
    actualOnlyCount: number;
  };
  oddsComparison: {
    shadowAmerican: number | null;
    shadowDecimal: number | null;
    actualAmerican: number | null;
    actualDecimal: number | null;
    note: string;
  };
  confidenceComparison: {
    shadow: number;
    actual: number | null;
    note: string;
  };
  dataUsedMissed: {
    shadow: {
      reasoning: string;
      legs: Array<{ rowId: string; optionText: string; pickReason: string | null }>;
      citedLessons: string[];
      dataIgnored: string[];
      missingData: string[];
    };
    actualSwarm: {
      reasoning: string | null;
      dataIgnored: string[];
      missingData: string[];
      note: string;
    };
  };
  logicDifferenceTrace: string[];
  comparisonObservation: string;
  lockedPickFile: string;
  lockedPickUnmodified: true;
}

export interface RunDailyComparisonParams {
  runsDir?: string;
  date?: string;
  pickPath?: string;
  betId?: string | null;
  outPath?: string | null;
  supabaseUrl?: string | null;
  serviceRoleKey?: string | null;
  fetchFn?: typeof fetch;
  now?: Date;
}

export interface RunDailyComparisonResult {
  comparison: ShadowComparison;
  comparisonPath: string;
}

const CHICAGO_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function chicagoDateOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  try {
    return CHICAGO_DATE.format(new Date(ms));
  } catch {
    return value.slice(0, 10);
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : item == null ? '' : String(item).trim()))
      .filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toOdds(value: unknown): number | null {
  const n = toNumber(value);
  return n !== null && Math.abs(n) >= 100 ? n : null;
}

function normalizeMarket(value: unknown): string | null {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'h2h' || raw === 'moneyline' || raw === 'ml') return 'ML';
  if (raw === 'spreads' || raw === 'spread' || raw === 'spr') return 'SPR';
  if (raw === 'totals' || raw === 'total' || raw === 'tot' || raw === 'ou' || raw === 'o/u') return 'TOT';
  return raw.toUpperCase();
}

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\([+-]?\d+\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sideTeamText(side: unknown): string {
  return normalizeText(
    String(side ?? '')
      .replace(/\([+-]?\d+\)/g, ' ')
      .replace(/\s+[+-]?\d+(?:\.\d+)?\s*$/, ' '),
  );
}

function totalSide(value: unknown): 'O' | 'U' | null {
  const raw = normalizeText(value);
  if (!raw) return null;
  if (raw === 'o' || raw.startsWith('over')) return 'O';
  if (raw === 'u' || raw.startsWith('under')) return 'U';
  return null;
}

function normalizeActualLeg(raw: unknown): ActualSwarmLeg | null {
  if (!isRecord(raw)) return null;
  const side = raw.side ?? raw.pickName ?? raw.selection ?? raw.description ?? null;
  const market = raw.market ?? null;
  const oddsAmerican =
    toOdds(raw.oddsAmerican) ??
    toOdds(raw.americanOdds) ??
    toOdds(raw.odds) ??
    toOdds(raw.price) ??
    toOdds(raw.best_price);
  return {
    side: typeof side === 'string' && side.trim() ? side.trim() : null,
    market: typeof market === 'string' && market.trim() ? market.trim() : null,
    line: toNumber(raw.line ?? raw.point),
    oddsAmerican,
    eventId:
      typeof (raw.eventId ?? raw.event_id) === 'string' && String(raw.eventId ?? raw.event_id).trim()
        ? String(raw.eventId ?? raw.event_id).trim()
        : null,
    matchup:
      typeof raw.matchup === 'string' && raw.matchup.trim()
        ? raw.matchup.trim()
        : [raw.awayTeam ?? raw.away_team, raw.homeTeam ?? raw.home_team].filter(Boolean).join(' @ ') || null,
    awayTeam:
      typeof (raw.awayTeam ?? raw.away_team) === 'string' && String(raw.awayTeam ?? raw.away_team).trim()
        ? String(raw.awayTeam ?? raw.away_team).trim()
        : null,
    homeTeam:
      typeof (raw.homeTeam ?? raw.home_team) === 'string' && String(raw.homeTeam ?? raw.home_team).trim()
        ? String(raw.homeTeam ?? raw.home_team).trim()
        : null,
  };
}

function parseLegsFromRow(value: unknown): ActualSwarmLeg[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeActualLeg).filter((leg): leg is ActualSwarmLeg => leg !== null);
}

function isParlayMarket(market: unknown): boolean {
  return String(market ?? '').trim().toLowerCase() === 'parlay';
}

function isParlayEventId(eventId: unknown): boolean {
  return String(eventId ?? '').trim().toLowerCase().startsWith('evt-swarm-parlay');
}

function isSwarmModel(model: unknown): boolean {
  return /swarm/i.test(String(model ?? ''));
}

function normalizeConfidence(value: unknown): number | null {
  const n = toNumber(value);
  if (n === null) return null;
  let out = n;
  if (out > 1 && out <= 100) out /= 100;
  if (out < 0) out = 0;
  if (out > 1) out = 1;
  return Math.round(out * 1000) / 1000;
}

interface ParsedCandidate {
  pick: ActualSwarmPick;
  createdAtMs: number;
}

function candidateFromBet(row: Record<string, any>, requestedBetId?: string | null): ParsedCandidate | null {
  const legs = parseLegsFromRow(row.legs);
  const parlay = isParlayMarket(row.market) || isParlayEventId(row.eventId) || legs.length >= 2;
  if (!parlay) return null;
  const createdAt = typeof row.dateAdded === 'string' ? row.dateAdded : null;
  const oddsAmerican = toOdds(row.odds);
  const reasoningRaw = row.aiReasoning ?? row.reason ?? row.analysis ?? null;
  const pick: ActualSwarmPick = {
    found: true,
    sourceTable: 'bets',
    sourceRecordId: String(row.id ?? ''),
    recommendationId: null,
    betId: requestedBetId || String(row.id ?? '') || null,
    workflowId:
      typeof (row.workflowId ?? row.swarmWorkflowId) === 'string'
        ? String(row.workflowId ?? row.swarmWorkflowId)
        : null,
    createdAt,
    aiModel: typeof row.aiModel === 'string' ? row.aiModel : null,
    status: typeof row.status === 'string' ? row.status : null,
    oddsAmerican,
    oddsDecimal: americanToDecimal(oddsAmerican),
    stakeUnits: toNumber(row.stake),
    confidence: normalizeConfidence(row.confidence),
    reasoning: typeof reasoningRaw === 'string' && reasoningRaw.trim() ? reasoningRaw.trim() : null,
    dataIgnored: toStringArray(row.dataIgnored ?? row.data_ignored),
    missingData: toStringArray(row.missingData ?? row.missing_data),
    legs,
  };
  return {
    pick,
    createdAtMs: createdAt ? Date.parse(createdAt) || 0 : 0,
  };
}

function candidatesFromRecommendationRow(
  row: Record<string, any>,
  requestedBetId?: string | null
): ParsedCandidate[] {
  const items = Array.isArray(row.recommendations) ? row.recommendations : [];
  const out: ParsedCandidate[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const legs = parseLegsFromRow(item.legs);
    const parlay =
      isParlayMarket(item.market) || isParlayEventId(item.eventId) || legs.length >= 2;
    if (!parlay) continue;
    const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null;
    if (requestedBetId) {
      const matchesRequested =
        requestedBetId === String(row.id ?? '') || requestedBetId === itemId;
      if (!matchesRequested) continue;
    }
    const createdAt =
      typeof item.dateAdded === 'string' && item.dateAdded.trim()
        ? item.dateAdded
        : typeof row.dateAdded === 'string'
          ? row.dateAdded
          : null;
    const oddsAmerican = toOdds(item.odds);
    const reasoningRaw = item.reason ?? item.analysis ?? item.summary ?? null;
    out.push({
      pick: {
        found: true,
        sourceTable: 'ai_recommendations',
        sourceRecordId: String(row.id ?? ''),
        recommendationId: itemId,
        betId: requestedBetId || itemId || (row.id ? String(row.id) : null),
        workflowId:
          typeof item.swarmWorkflowId === 'string'
            ? item.swarmWorkflowId
            : typeof item.workflowId === 'string'
              ? item.workflowId
              : null,
        createdAt,
        aiModel:
          typeof row.aiModel === 'string'
            ? row.aiModel
            : typeof item.aiModel === 'string'
              ? item.aiModel
              : null,
        status: typeof item.status === 'string' ? item.status : null,
        oddsAmerican,
        oddsDecimal: americanToDecimal(oddsAmerican),
        stakeUnits: toNumber(item.recommendedStake ?? item.stake),
        confidence: normalizeConfidence(item.confidence ?? row.confidence),
        reasoning: typeof reasoningRaw === 'string' && reasoningRaw.trim() ? reasoningRaw.trim() : null,
        dataIgnored: toStringArray(item.dataIgnored ?? item.data_ignored),
        missingData: toStringArray(item.missingData ?? item.missing_data),
        legs,
      },
      createdAtMs: createdAt ? Date.parse(createdAt) || 0 : 0,
    });
  }
  return out;
}

function supabaseHeaders(serviceRoleKey: string): Record<string, string> {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    Accept: 'application/json',
  };
}

async function supabaseSelect(params: {
  supabaseUrl: string;
  serviceRoleKey: string;
  query: string;
  fetchFn: typeof fetch;
}): Promise<any[]> {
  const base = params.supabaseUrl.replace(/\/+$/, '');
  const res = await params.fetchFn(`${base}/rest/v1/${params.query}`, {
    method: 'GET',
    headers: supabaseHeaders(params.serviceRoleKey),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Supabase lookup failed (HTTP ${res.status}): ${text.slice(0, 180)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Supabase lookup returned non-JSON');
  }
  return Array.isArray(parsed) ? parsed : [];
}

async function findActualSwarmPick(params: {
  date: string;
  betId?: string | null;
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchFn: typeof fetch;
}): Promise<{
  pick: ActualSwarmPick | null;
  mode: 'bet_id' | 'auto';
  sourceTable: 'bets' | 'ai_recommendations' | null;
  candidatesChecked: number;
  duplicatesConsidered: number;
  note: string;
}> {
  const { date, betId, supabaseUrl, serviceRoleKey, fetchFn } = params;
  const base = { supabaseUrl, serviceRoleKey, fetchFn };
  const requestedId = betId ? String(betId).trim() : '';

  if (requestedId) {
    const encoded = encodeURIComponent(requestedId);
    const betRows = await supabaseSelect({
      ...base,
      query: `bets?id=eq.${encoded}&select=*&limit=1`,
    });
    if (betRows.length > 0) {
      const candidate = candidateFromBet(betRows[0]!, requestedId);
      if (candidate) {
        return {
          pick: candidate.pick,
          mode: 'bet_id',
          sourceTable: 'bets',
          candidatesChecked: 1,
          duplicatesConsidered: 0,
          note: `Matched bets row ${requestedId}.`,
        };
      }
      return {
        pick: null,
        mode: 'bet_id',
        sourceTable: 'bets',
        candidatesChecked: 1,
        duplicatesConsidered: 0,
        note: `Row ${requestedId} found in bets, but it is not a parlay record.`,
      };
    }
    const recRows = await supabaseSelect({
      ...base,
      query: `ai_recommendations?id=eq.${encoded}&select=*&limit=1`,
    });
    if (recRows.length > 0) {
      const candidates = candidatesFromRecommendationRow(recRows[0]!, null);
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.createdAtMs - a.createdAtMs);
        return {
          pick: candidates[0]!.pick,
          mode: 'bet_id',
          sourceTable: 'ai_recommendations',
          candidatesChecked: 1,
          duplicatesConsidered: Math.max(0, candidates.length - 1),
          note: `Matched ai_recommendations row ${requestedId}.`,
        };
      }
      return {
        pick: null,
        mode: 'bet_id',
        sourceTable: 'ai_recommendations',
        candidatesChecked: 1,
        duplicatesConsidered: 0,
        note: `Row ${requestedId} found in ai_recommendations, but it has no parlay item.`,
      };
    }
    // The id may be a nested recommendation item id; scan recent rows for it.
    const recentRecs = await supabaseSelect({
      ...base,
      query: 'ai_recommendations?select=*&order=dateAdded.desc&limit=200',
    });
    for (const row of recentRecs) {
      const items = Array.isArray(row.recommendations) ? row.recommendations : [];
      if (!items.some((item: any) => isRecord(item) && String(item.id ?? '') === requestedId)) {
        continue;
      }
      const candidates = candidatesFromRecommendationRow(row, requestedId);
      if (candidates.length > 0) {
        return {
          pick: candidates[0]!.pick,
          mode: 'bet_id',
          sourceTable: 'ai_recommendations',
          candidatesChecked: 1,
          duplicatesConsidered: 0,
          note: `Matched ai_recommendations item ${requestedId} inside row ${row.id}.`,
        };
      }
    }
    return {
      pick: null,
      mode: 'bet_id',
      sourceTable: null,
      candidatesChecked: 0,
      duplicatesConsidered: 0,
      note: `No bets or ai_recommendations parlay found for bet id ${requestedId}.`,
    };
  }

  const betRows = await supabaseSelect({
    ...base,
    query: 'bets?select=*&order=dateAdded.desc&limit=200',
  });
  const recRows = await supabaseSelect({
    ...base,
    query: 'ai_recommendations?select=*&order=dateAdded.desc&limit=200',
  });
  const sameDay: ParsedCandidate[] = [];
  let checked = 0;
  for (const row of betRows) {
    checked += 1;
    if (chicagoDateOf(row.dateAdded) !== date) continue;
    if (!isSwarmModel(row.aiModel)) continue;
    const candidate = candidateFromBet(row);
    if (candidate) sameDay.push(candidate);
  }
  for (const row of recRows) {
    checked += 1;
    if (chicagoDateOf(row.dateAdded) !== date) continue;
    if (!isSwarmModel(row.aiModel)) continue;
    for (const candidate of candidatesFromRecommendationRow(row)) {
      if (candidate.pick.createdAt && chicagoDateOf(candidate.pick.createdAt) !== date) continue;
      sameDay.push(candidate);
    }
  }
  sameDay.sort((a, b) => b.createdAtMs - a.createdAtMs);
  if (sameDay.length === 0) {
    return {
      pick: null,
      mode: 'auto',
      sourceTable: null,
      candidatesChecked: checked,
      duplicatesConsidered: 0,
      note: `No same-day (${date} America/Chicago) swarm parlay bet or recommendation found in bets/ai_recommendations.`,
    };
  }
  const best = sameDay[0]!.pick;
  return {
    pick: best,
    mode: 'auto',
    sourceTable: best.sourceTable,
    candidatesChecked: checked,
    duplicatesConsidered: sameDay.length - 1,
    note:
      `Auto-found ${best.sourceTable} ${best.sourceRecordId}.` +
      (sameDay.length > 1
        ? ` Latest of ${sameDay.length} same-day swarm parlay candidates; older candidates are not compared.`
        : ''),
  };
}

function legMatches(shadow: ShadowPickLeg, actual: ActualSwarmLeg): { match: boolean; basis: string } {
  const sMarket = normalizeMarket(shadow.market);
  const aMarket = normalizeMarket(actual.market);
  if (sMarket && aMarket && sMarket !== aMarket) {
    return { match: false, basis: `market mismatch (${sMarket} vs ${aMarket})` };
  }
  if (shadow.line !== null && actual.line !== null && Math.abs(shadow.line - actual.line) > 1e-6) {
    return { match: false, basis: `line mismatch (${shadow.line} vs ${actual.line})` };
  }
  const sEvent = String(shadow.eventId ?? '').trim();
  const aEvent = String(actual.eventId ?? '').trim();
  if (sEvent && aEvent && sEvent !== aEvent) {
    return { match: false, basis: `event mismatch (${sEvent} vs ${aEvent})` };
  }
  const sameEvent = Boolean(sEvent && aEvent && sEvent === aEvent);

  if ((sMarket || '') === 'TOT' || (aMarket || '') === 'TOT') {
    const sSide = totalSide(shadow.selection) ?? totalSide(shadow.optionText);
    const aSide = totalSide(actual.side);
    if (sSide && aSide && sSide !== aSide) {
      return { match: false, basis: `total side mismatch (${sSide} vs ${aSide})` };
    }
    return {
      match: Boolean(sSide && aSide && sSide === aSide),
      basis: sameEvent ? 'same event + total side' : 'total side + line match',
    };
  }

  const sSideText = sideTeamText(shadow.selection || shadow.optionText);
  const aSideText = sideTeamText(actual.side);
  const teamMatchBits = (aSideText || '').split(' ').filter((word) => word.length >= 3);
  const sBits = new Set((sSideText || '').split(' ').filter((word) => word.length >= 2));
  const teamMatches =
    Boolean(sSideText && aSideText) &&
    (sSideText === aSideText ||
      teamMatchBits.some((word) => sBits.has(word)) ||
      (aSideText.length >= 4 && sSideText.includes(aSideText)) ||
      (sSideText.length >= 4 && aSideText.includes(sSideText)));

  if (sameEvent && (teamMatches || !sSideText || !aSideText)) {
    return { match: true, basis: 'same event + market/line' };
  }
  if (teamMatches) {
    return { match: true, basis: 'same team/side + market/line' };
  }
  return { match: false, basis: 'different event and side' };
}

function legLabel(leg: ActualSwarmLeg, index: number): string {
  const parts = [
    leg.market ? normalizeMarket(leg.market) : null,
    leg.side,
    leg.line !== null ? leg.line : null,
    leg.oddsAmerican !== null ? `(${leg.oddsAmerican})` : null,
  ].filter((part) => part !== null && part !== undefined && String(part).trim() !== '');
  return parts.length > 0 ? parts.join(' ') : `actual leg ${index + 1}`;
}

function formatOdds(american: number | null): string {
  if (american === null) return 'n/a';
  return american > 0 ? `+${american}` : String(american);
}

function truncate(text: string | null | undefined, max: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'not recorded';
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

export function comparisonObservationFromComparison(comparison: ShadowComparison): string {
  if (comparison.status === 'skipped_shadow_no_play') {
    return `Comparison: skipped (shadow no_play${comparison.skipReason ? `: ${truncate(comparison.skipReason, 120)}` : ''}); no rule change.`;
  }
  if (comparison.status === 'skipped_lookup_error') {
    return `Comparison: lookup error (${truncate(comparison.skipReason, 120)}); no rule change.`;
  }
  if (comparison.status === 'skipped_no_actual_swarm_bet' || !comparison.actualSwarm) {
    return `Comparison: actual swarm bet not found (${truncate(comparison.skipReason || comparison.lookup.note, 120)}); skipped, no rule change.`;
  }
  const lc = comparison.legComparison;
  return (
    `Comparison (observation only; no rule change): same legs ${lc.sameCount}, ` +
    `shadow-only ${lc.shadowOnlyCount}, actual-only ${lc.actualOnlyCount}; ` +
    `shadow odds ${formatOdds(comparison.oddsComparison.shadowAmerican)} vs actual ${formatOdds(comparison.oddsComparison.actualAmerican)}; ` +
    `shadow confidence ${comparison.confidenceComparison.shadow} vs actual ${
      comparison.confidenceComparison.actual === null ? 'n/a' : comparison.confidenceComparison.actual
    }.`
  );
}

export async function runDailyComparison(
  params: RunDailyComparisonParams
): Promise<RunDailyComparisonResult> {
  const now = params.now || new Date();
  const generatedAt = now.toISOString();
  let pickPath: string;
  if (params.pickPath) {
    pickPath = path.resolve(params.pickPath);
  } else {
    if (!params.date) throw new Error('Missing date for comparison');
    if (!params.runsDir) throw new Error('Missing runsDir for comparison');
    pickPath = path.join(dateDirFor(params.runsDir, params.date), 'pick.json');
  }
  const pickRaw = await readFile(pickPath, 'utf8');
  let pick: ShadowLockedPick;
  try {
    pick = JSON.parse(pickRaw);
  } catch {
    throw new Error(`Locked pick at ${pickPath} is not valid JSON`);
  }
  if (!pick || typeof pick !== 'object' || pick.tool !== 'shadow-swarm-daily-pick') {
    throw new Error(`File at ${pickPath} is not a shadow-swarm daily pick record`);
  }
  const date = params.date || pick.date;
  const outPath = params.outPath
    ? path.resolve(params.outPath)
    : path.join(path.dirname(pickPath), 'comparison.json');

  const supabaseUrl = String(params.supabaseUrl ?? process.env.SUPABASE_URL ?? '').trim();
  const serviceRoleKey = String(
    params.serviceRoleKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  ).trim();
  const fetchFn = params.fetchFn ?? fetch;

  const shadowPick: ShadowComparison['shadowPick'] = {
    status: pick.status,
    ...(pick.noPlayReason ? { noPlayReason: pick.noPlayReason } : {}),
    confidence: pick.confidence,
    confidenceSource: pick.confidenceSource,
    winProbability: pick.winProbability ?? null,
    winProbabilitySource: pick.winProbabilitySource ?? null,
    probabilityCalibration: pick.probabilityCalibration ?? null,
    stakeUnits: pick.stake.units,
    parlayAmericanOdds: pick.parlay.americanOdds,
    parlayDecimalOdds: pick.parlay.decimalOdds,
    reasoning: pick.reasoning,
    legs: pick.legs.map((leg) => ({
      rowId: leg.rowId,
      eventId: leg.eventId,
      matchup: leg.matchup,
      optionText: leg.optionText,
      market: leg.market,
      selection: leg.selection,
      line: leg.line,
      oddsAmerican: leg.oddsAmerican,
      pickReason: leg.pickReason,
      ...(leg.skippedChecks && leg.skippedChecks.length > 0
        ? { skippedChecks: leg.skippedChecks }
        : {}),
    })),
    lessonCitations: pick.lessonCitations.map((citation) => citation.id),
  };

  let actualPick: ActualSwarmPick | null = null;
  let status: ComparisonStatus = 'skipped_no_actual_swarm_bet';
  let skipReason: string | undefined;
  let lookup: ShadowComparison['lookup'] = {
    mode: params.betId ? 'bet_id' : 'auto',
    requestedBetId: params.betId ? String(params.betId).trim() : null,
    sourceTable: null,
    candidatesChecked: 0,
    duplicatesConsidered: 0,
    note: '',
  };

  if (pick.status === 'no_play') {
    status = 'skipped_shadow_no_play';
    skipReason = pick.noPlayReason || 'shadow pick is no_play';
    lookup.note = 'Comparison skipped because the locked shadow pick is no_play.';
  } else if (!supabaseUrl || !serviceRoleKey) {
    status = 'skipped_lookup_error';
    skipReason = 'Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY for actual swarm lookup.';
    lookup.note = 'Supabase lookup not attempted; credentials missing.';
  } else {
    try {
      const found = await findActualSwarmPick({
        date,
        betId: params.betId ?? null,
        supabaseUrl,
        serviceRoleKey,
        fetchFn,
      });
      lookup = {
        mode: found.mode,
        requestedBetId: params.betId ? String(params.betId).trim() : null,
        sourceTable: found.sourceTable,
        candidatesChecked: found.candidatesChecked,
        duplicatesConsidered: found.duplicatesConsidered,
        note: found.note,
      };
      if (found.pick) {
        actualPick = found.pick;
        status = 'compared';
      } else {
        status = 'skipped_no_actual_swarm_bet';
        skipReason = found.note;
      }
    } catch (err: any) {
      status = 'skipped_lookup_error';
      skipReason = String(err?.message || err || 'actual swarm lookup failed');
      lookup.note = 'Supabase lookup failed.';
    }
  }

  const sameLegs: MatchedLegPair[] = [];
  const shadowOnly: ShadowComparison['legComparison']['shadowOnly'] = [];
  const actualOnly: ShadowComparison['legComparison']['actualOnly'] = [];
  const matchedActualIdx = new Set<number>();
  if (actualPick) {
    for (const leg of pick.legs) {
      let matchedIndex = -1;
      let matchBasis = '';
      for (let i = 0; i < actualPick.legs.length; i += 1) {
        if (matchedActualIdx.has(i)) continue;
        const candidate = actualPick.legs[i]!;
        const result = legMatches(leg, candidate);
        if (result.match) {
          matchedIndex = i;
          matchBasis = result.basis;
          break;
        }
      }
      if (matchedIndex >= 0) {
        matchedActualIdx.add(matchedIndex);
        const actualLeg = actualPick.legs[matchedIndex]!;
        sameLegs.push({
          shadowRowId: leg.rowId,
          shadowOptionText: leg.optionText,
          actualIndex: matchedIndex,
          actualLabel: legLabel(actualLeg, matchedIndex),
          eventId: leg.eventId || actualLeg.eventId,
          market: normalizeMarket(leg.market || actualLeg.market),
          line: leg.line ?? actualLeg.line,
          matchBasis,
          ...(leg.skippedChecks && leg.skippedChecks.length > 0
            ? { skippedChecks: leg.skippedChecks }
            : {}),
        });
      } else {
        shadowOnly.push({
          rowId: leg.rowId,
          optionText: leg.optionText,
          eventId: leg.eventId,
          market: normalizeMarket(leg.market),
          line: leg.line,
          ...(leg.skippedChecks && leg.skippedChecks.length > 0
            ? { skippedChecks: leg.skippedChecks }
            : {}),
        });
      }
    }
    actualPick.legs.forEach((leg, i) => {
      if (matchedActualIdx.has(i)) return;
      actualOnly.push({
        actualIndex: i,
        label: legLabel(leg, i),
        eventId: leg.eventId,
        market: normalizeMarket(leg.market),
        line: leg.line,
      });
    });
  } else {
    for (const leg of pick.legs) {
      shadowOnly.push({
        rowId: leg.rowId,
        optionText: leg.optionText,
        eventId: leg.eventId,
        market: normalizeMarket(leg.market),
        line: leg.line,
        ...(leg.skippedChecks && leg.skippedChecks.length > 0
          ? { skippedChecks: leg.skippedChecks }
          : {}),
      });
    }
  }

  const oddsComparison: ShadowComparison['oddsComparison'] = {
    shadowAmerican: pick.parlay.americanOdds,
    shadowDecimal: pick.parlay.decimalOdds,
    actualAmerican: actualPick?.oddsAmerican ?? null,
    actualDecimal: actualPick?.oddsDecimal ?? null,
    note: actualPick
      ? `Shadow parlay ${formatOdds(pick.parlay.americanOdds)} vs actual swarm parlay ${formatOdds(actualPick.oddsAmerican)}.`
      : 'Actual swarm parlay odds not available.',
  };

  const confidenceComparison: ShadowComparison['confidenceComparison'] = {
    shadow: pick.confidence,
    actual: actualPick?.confidence ?? null,
    note: actualPick
      ? actualPick.confidence === null
        ? 'Actual swarm record has no confidence field; comparison uses odds and legs only.'
        : `Shadow confidence ${pick.confidence} vs actual ${actualPick.confidence}.`
      : 'Actual swarm confidence not available.',
  };

  const dataUsedMissed: ShadowComparison['dataUsedMissed'] = {
    shadow: {
      reasoning: pick.reasoning,
      legs: pick.legs.map((leg) => ({
        rowId: leg.rowId,
        optionText: leg.optionText,
        pickReason: leg.pickReason,
      })),
      citedLessons: pick.lessonCitations.map((citation) => citation.id),
      dataIgnored: [...pick.managerReported.dataIgnored],
      missingData: [...pick.managerReported.missingData],
    },
    actualSwarm: {
      reasoning: actualPick?.reasoning ?? null,
      dataIgnored: actualPick?.dataIgnored ?? [],
      missingData: actualPick?.missingData ?? [],
      note: actualPick
        ? actualPick.reasoning
          ? 'Actual swarm reasoning taken from the stored bet/recommendation record.'
          : 'Actual swarm record has no stored reasoning; data used is inferred from its legs only.'
        : 'Actual swarm record not found.',
    },
  };

  const logicDifferenceTrace: string[] = [];
  if (status === 'compared' && actualPick) {
    logicDifferenceTrace.push(
      `Shadow ${pick.status} ${pick.legs.length} leg(s), parlay ${formatOdds(pick.parlay.americanOdds)}, confidence ${pick.confidence} (${pick.confidenceSource}); ` +
        `actual swarm ${actualPick.legs.length} leg(s), parlay ${formatOdds(actualPick.oddsAmerican)}, confidence ${
          actualPick.confidence === null ? 'not recorded' : actualPick.confidence
        } (${actualPick.sourceTable}).`
    );
    logicDifferenceTrace.push(
      `Leg overlap: ${sameLegs.length} same, ${shadowOnly.length} shadow-only, ${actualOnly.length} actual-only.`
    );
    logicDifferenceTrace.push(
      `Same legs: ${
        sameLegs.length > 0
          ? sameLegs.map((m) => `${m.shadowRowId}=${m.actualLabel}`).join('; ')
          : 'none'
      }.`
    );
    logicDifferenceTrace.push(
      `Shadow-only legs: ${
        shadowOnly.length > 0 ? shadowOnly.map((l) => `${l.rowId} ${l.optionText}`).join('; ') : 'none'
      }.`
    );
    logicDifferenceTrace.push(
      `Actual-only legs: ${
        actualOnly.length > 0 ? actualOnly.map((l) => l.label).join('; ') : 'none'
      }.`
    );
    logicDifferenceTrace.push(
      `Shadow rationale: ${truncate(pick.reasoning, 260)} | actual rationale: ${truncate(actualPick.reasoning, 260)}.`
    );
    logicDifferenceTrace.push(
      `Shadow cited lessons: ${
        pick.lessonCitations.length > 0 ? pick.lessonCitations.map((c) => c.id).join(', ') : 'none'
      }; actual lessons cited: not recorded in the stored route record.`
    );
    logicDifferenceTrace.push(
      `Shadow reported data ignored: ${
        pick.managerReported.dataIgnored.length > 0
          ? truncate(pick.managerReported.dataIgnored.join('; '), 180)
          : 'none'
      }; missing: ${
        pick.managerReported.missingData.length > 0
          ? truncate(pick.managerReported.missingData.join('; '), 180)
          : 'none'
      }.`
    );
    logicDifferenceTrace.push(
      'Observation only: one post-lock comparison never promotes or rewrites a lesson rule.'
    );
  } else {
    logicDifferenceTrace.push(
      `Comparison skipped (${status})${skipReason ? `: ${truncate(skipReason, 220)}` : ''}.`
    );
    logicDifferenceTrace.push(
      'Shadow pick was locked before this lookup; no actual swarm data was used in shadow prompts.'
    );
  }

  const comparison: ShadowComparison = {
    tool: 'shadow-swarm-daily-comparison',
    schemaVersion: 1,
    date,
    pickId: pick.pickId,
    generatedAt,
    status,
    ...(skipReason ? { skipReason } : {}),
    actualSwarmRan: actualPick ? true : status === 'skipped_no_actual_swarm_bet' ? false : null,
    lookup,
    shadowPick,
    actualSwarm: actualPick,
    legComparison: {
      sameLegs,
      shadowOnly,
      actualOnly,
      sameCount: sameLegs.length,
      shadowOnlyCount: shadowOnly.length,
      actualOnlyCount: actualOnly.length,
    },
    oddsComparison,
    confidenceComparison,
    dataUsedMissed,
    logicDifferenceTrace,
    comparisonObservation: '',
    lockedPickFile: pickPath,
    lockedPickUnmodified: true,
  };
  comparison.comparisonObservation = comparisonObservationFromComparison(comparison);

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  return { comparison, comparisonPath: outPath };
}

export interface ShadowAuditComparisonSummary {
  file: string;
  status: ComparisonStatus;
  actualSwarmFound: boolean;
  sameLegs: number;
  shadowOnlyLegs: number;
  actualOnlyLegs: number;
  summary: string;
  rulesChangedByComparison: false;
}

export async function readComparisonSummaryForAudit(
  pickPath: string
): Promise<ShadowAuditComparisonSummary | null> {
  const file = path.join(path.dirname(path.resolve(pickPath)), 'comparison.json');
  let parsed: any;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.tool !== 'shadow-swarm-daily-comparison') {
    return null;
  }
  const sameLegs = Number(parsed.legComparison?.sameCount ?? 0) || 0;
  const shadowOnlyLegs = Number(parsed.legComparison?.shadowOnlyCount ?? 0) || 0;
  const actualOnlyLegs = Number(parsed.legComparison?.actualOnlyCount ?? 0) || 0;
  const summary =
    typeof parsed.comparisonObservation === 'string' && parsed.comparisonObservation.trim()
      ? parsed.comparisonObservation.trim()
      : `Comparison status ${String(parsed.status ?? 'unknown')}`;
  return {
    file,
    status: (parsed.status as ComparisonStatus) || 'skipped_lookup_error',
    actualSwarmFound: Boolean(parsed.actualSwarm),
    sameLegs,
    shadowOnlyLegs,
    actualOnlyLegs,
    summary,
    rulesChangedByComparison: false,
  };
}

