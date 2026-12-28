import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getEventIdForPick, parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import type { ShadowSnapshot } from './adapter.ts';
import type { RowLineFreshness, RowLineMovement } from '../../src/swarm/tools/marketRowBinding.ts';
import { assertShadowSnapshotContextComplete } from './snapshotContext.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import {
  buildBoardFreshness,
  buildRowLineFreshness,
  SHADOW_LINE_FRESHNESS_AGE_UNAVAILABLE,
} from './lineFreshness.ts';
import { buildRowLineMovement } from './lineMovement.ts';
import { buildCriticLineCheck } from './criticLineSource.ts';
import {
  SHADOW_DAILY_PARLAY_LEGS,
  SHADOW_INSUFFICIENT_APPROVED_LEGS,
} from './contracts.ts';
import {
  readProbabilityCalibrationMarker,
  unavailableProbabilityCalibration,
  type ProbabilityCalibrationResult,
} from '../../src/swarm/feedback/probabilityCalibration.ts';
import { ALL_PROVIDERS_EXHAUSTED_OUTCOME } from '../../src/swarm/providers/limiter.ts';
import type { ShadowCriticLineCheck, ShadowRunReport } from './types.ts';
import {
  americanToDecimal,
  decimalToAmerican,
  impliedProbability,
} from './gradingMath.ts';
import {
  applyEngineVetoRules,
  type EngineVetoLegInput,
  type EngineVetoSkippedCheck,
} from './engineVeto.ts';
import {
  appendPickLogLineToText,
  loadLessonsDocument,
  writeLessonsTextSafely,
  type LessonsDocument,
  type ShadowLessonApplied,
} from './lessons.ts';

export interface ShadowPickLeg {
  rowId: string;
  eventId: string | null;
  sport: string | null;
  matchup: string | null;
  optionText: string;
  market: string | null;
  selection: string | null;
  line: number | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
  pickReason: string | null;
  lineFreshness?: RowLineFreshness | null;
  lineMovement?: RowLineMovement | null;
  isSteamMove?: boolean | null;
  steamDirection?: string | null;
  skippedChecks?: EngineVetoSkippedCheck[];
}

export interface ShadowLessonCitation {
  id: string;
  kind: 'rule' | 'observation';
  text: string;
}

export interface ShadowLockedPick {
  tool: 'shadow-swarm-daily-pick';
  pickId: string;
  date: string;
  snapshotId: string | null;
  runId: string;
  lockedAt: string;
  finalStatus: string;
  status: 'locked' | 'no_play';
  noPlayReason?: string;
  reasoning: string;
  stake: { units: number; source: 'manager' | 'default' };
  confidence: number;
  confidenceSource: string;
  /** Explicit calibrated parlay win probability (0..1) required to lock; never derived from confidence. */
  winProbability?: number | null;
  winProbabilitySource?: string | null;
  /** Raw/calibrated probability provenance, version and sample size from the Manager contract. */
  probabilityCalibration?: ProbabilityCalibrationResult | null;
  legs: ShadowPickLeg[];
  parlay: { legCount: number; decimalOdds: number | null; americanOdds: number | null };
  /** Legs offered to the Manager (Critic-approved/risk rows, or manager picks when no consensus). */
  legsOffered?: number;
  /** Legs that passed Manager/line/engine checks and locked. */
  legsPassed?: number;
  /** Why the final leg count came out as it did (adaptive or full count). */
  legCountReason?: string;
  lessonCitations: ShadowLessonCitation[];
  lessonsApplied: ShadowLessonApplied[];
  lessonsHash: string | null;
  lessonsVersion: string | null;
  managerReported: {
    dataIgnored: string[];
    missingData: string[];
    nextChanges: string[];
  };
  sourceReportFile?: string;
}

export interface RowCatalogEntry {
  rowId: string;
  eventId: string | null;
  sport: string | null;
  matchup: string | null;
  optionText: string;
  market: string | null;
  selection: string | null;
  line: number | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
  lineFreshness?: RowLineFreshness | null;
  lineMovement?: RowLineMovement | null;
}

export function roundTo(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Accepts only an explicit probability in [0, 1] (or a percent string); never derives one from confidence. */
export function normalizeWinProbability(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > 1) return null;
    return roundTo(value, 4);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const isPercent = trimmed.endsWith('%');
    const numeric = Number(isPercent ? trimmed.slice(0, -1).trim() : trimmed);
    if (!Number.isFinite(numeric)) return null;
    const probability = isPercent ? numeric / 100 : numeric;
    if (probability < 0 || probability > 1) return null;
    return roundTo(probability, 4);
  }
  return null;
}

export { americanToDecimal, decimalToAmerican, impliedProbability };

function parseOddsFromText(text: string): number | null {
  const matches = Array.from(text.matchAll(/\(([+-]?\d{2,4})\)/g));
  if (matches.length === 0) return null;
  const raw = matches[matches.length - 1]![1]!;
  const value = Number(raw);
  if (!Number.isFinite(value) || Math.abs(value) < 100) return null;
  return value;
}

function parseNumberAfter(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseOptionText(optionText: string): {
  market: string | null;
  selection: string | null;
  line: number | null;
  oddsAmerican: number | null;
} {
  const oddsAmerican = parseOddsFromText(optionText);
  const rest = optionText.replace(/\s*\([+-]?\d{2,4}\)\s*/g, ' ').trim();
  let match = rest.match(/^(SPR|SPREAD)\s+(.+?)\s+([+-]?\d+(?:\.\d+)?)$/i);
  if (match) {
    return {
      market: 'SPR',
      selection: match[2]!.trim(),
      line: parseNumberAfter(match[3]),
      oddsAmerican,
    };
  }
  match = rest.match(/^(ML|MONEYLINE)\s+(.+)$/i);
  if (match) {
    return { market: 'ML', selection: match[2]!.trim(), line: null, oddsAmerican };
  }
  match = rest.match(/^(TOT|TOTAL|O\/U)\s+([OU])\s*([+-]?\d+(?:\.\d+)?)$/i);
  if (match) {
    return {
      market: 'TOT',
      selection: match[2]!.toUpperCase(),
      line: parseNumberAfter(match[3]),
      oddsAmerican,
    };
  }
  const firstToken = rest.match(/^([A-Za-z][A-Za-z0-9/]*)\b/);
  const market = firstToken ? firstToken[1]!.toUpperCase() : null;
  const selection = market ? rest.slice(firstToken![0].length).trim() || null : rest || null;
  return { market, selection, line: null, oddsAmerican };
}

/** Indexes compact-slate option rows (and R# table lines as fallback) from snapshot data. */
export function buildRowCatalog(
  data: string,
  options: { slateDate?: string | null; referenceTimeMs?: number | null } = {}
): Map<string, RowCatalogEntry> {
  const headers = parseGameHeaders(data, undefined);
  const entries = parseSnapshotUnifiedDossier(data);
  const boardFreshness = buildBoardFreshness({
    headers,
    entries,
    slateDate: options.slateDate,
    referenceTimeMs: options.referenceTimeMs,
  });
  const catalog = new Map<string, RowCatalogEntry>();
  for (const header of headers) {
    for (const option of header.options || []) {
      if (!option.id || !/^R\d+$/i.test(option.id.trim())) continue;
      const rowId = option.id.trim().toUpperCase();
      if (catalog.has(rowId)) continue;
      const parsed = parseOptionText(option.text);
      const lineFreshness =
        boardFreshness.rows.get(rowId) ||
        buildRowLineFreshness({
          placedLine: option.text.trim(),
          header,
          slateDate: options.slateDate,
          referenceTimeMs: boardFreshness.referenceTimeMs,
        });
      const lineMovement =
        boardFreshness.movements.get(rowId) ||
        buildRowLineMovement({
          placedLine: option.text.trim(),
          header,
          freshness: lineFreshness,
        });
      catalog.set(rowId, {
        rowId,
        eventId: header.eventId || null,
        sport: header.sport || null,
        matchup: `${header.away} @ ${header.home}`,
        optionText: option.text.trim(),
        market: parsed.market,
        selection: parsed.selection,
        line: parsed.line,
        oddsAmerican: parsed.oddsAmerican,
        oddsDecimal: americanToDecimal(parsed.oddsAmerican),
        lineFreshness,
        lineMovement,
      });
    }
  }
  for (const rawLine of data.split(/\r?\n/)) {
    const line = rawLine.trim();
    const tableRow = line.match(/^(R\d+)\s*\|\s*(.+)$/);
    if (!tableRow) continue;
    const rowId = tableRow[1]!.toUpperCase();
    if (catalog.has(rowId)) continue;
    const optionText = tableRow[2]!.trim();
    const parsed = parseOptionText(optionText);
    let eventId: string | null = null;
    try {
      const fromPick = getEventIdForPick({ row: rowId }, headers);
      eventId = fromPick || null;
    } catch {
      eventId = null;
    }
    const header = eventId ? headers.find((h) => h.eventId === eventId) : undefined;
    const lineFreshness =
      boardFreshness.rows.get(rowId) ||
      buildRowLineFreshness({
        placedLine: optionText,
        header,
        market: entries.find((entry) => entry.eventId === eventId)?.market,
        asOf: entries.find((entry) => entry.eventId === eventId)?.asOf,
        slateDate: options.slateDate,
        referenceTimeMs: boardFreshness.referenceTimeMs,
      });
    const entryMarket = entries.find((entry) => entry.eventId === eventId)?.market;
    const lineMovement =
      boardFreshness.movements.get(rowId) ||
      buildRowLineMovement({
        placedLine: optionText,
        market: entryMarket,
        header,
        freshness: lineFreshness,
      });
    catalog.set(rowId, {
      rowId,
      eventId,
      sport: header?.sport || null,
      matchup: header ? `${header.away} @ ${header.home}` : null,
      optionText,
      market: parsed.market,
      selection: parsed.selection,
      line: parsed.line,
      oddsAmerican: parsed.oddsAmerican,
      oddsDecimal: americanToDecimal(parsed.oddsAmerican),
      lineFreshness,
      lineMovement,
    });
  }
  return catalog;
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

function extractManagerReported(manager: any): ShadowLockedPick['managerReported'] {
  const meta = manager && typeof manager.metadata === 'object' && manager.metadata ? manager.metadata : {};
  return {
    dataIgnored: toStringArray(
      manager?.dataIgnored ?? manager?.data_ignored ?? meta.dataIgnored ?? meta.data_ignored ?? meta.ignoredData
    ),
    missingData: toStringArray(
      manager?.missingData ?? manager?.missing_data ?? meta.missingData ?? meta.missing_data
    ),
    nextChanges: toStringArray(
      manager?.nextChanges ?? manager?.next_changes ?? meta.nextChanges ?? meta.next_changes
    ),
  };
}

function extractNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const match = value.match(/-?\d+(?:\.\d+)?/);
      if (match) {
        const n = Number(match[0]);
        if (Number.isFinite(n)) return n;
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      const nested = extractNumber(obj.units, obj.value, obj.amount);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function extractStake(manager: any): ShadowLockedPick['stake'] {
  const meta = manager && typeof manager.metadata === 'object' && manager.metadata ? manager.metadata : {};
  const units = extractNumber(
    meta.stakeUnits,
    meta.stake_units,
    meta.stake,
    manager?.stakeUnits,
    manager?.stake_units,
    manager?.stake
  );
  if (units !== null && units > 0) {
    return { units: roundTo(units, 2), source: 'manager' };
  }
  return { units: 1, source: 'default' };
}

function extractConfidence(manager: any, report: ShadowRunReport): { confidence: number; source: string } {
  const meta = manager && typeof manager.metadata === 'object' && manager.metadata ? manager.metadata : {};
  const direct = extractNumber(meta.confidence, manager?.confidence, manager?.parlayConfidence, meta.parlayConfidence);
  const normalize = (value: number): number => {
    let n = value;
    if (n > 1 && n <= 100) n /= 100;
    if (n < 0) n = 0;
    if (n > 1) n = 1;
    return roundTo(n, 3);
  };
  if (direct !== null) return { confidence: normalize(direct), source: 'manager' };

  const pickConfidences = Array.isArray(manager?.picks)
    ? manager.picks
        .map((pick: any) => (pick && typeof pick === 'object' ? extractNumber(pick.confidence) : null))
        .filter((n: number | null): n is number => n !== null)
    : [];
  if (pickConfidences.length > 0) {
    const avg = pickConfidences.reduce((sum: number, n: number) => sum + n, 0) / pickConfidences.length;
    return { confidence: normalize(avg), source: 'pick_average' };
  }

  const seatConfidences = report.seats
    .filter((seat) => seat.seat === 'a1' || seat.seat === 'a2' || seat.seat === 'critic')
    .map((seat) => (seat.parsedJson && typeof seat.parsedJson === 'object' ? Number((seat.parsedJson as any).confidence) : NaN))
    .filter((n) => Number.isFinite(n));
  if (seatConfidences.length > 0) {
    const avg = seatConfidences.reduce((sum, n) => sum + n, 0) / seatConfidences.length;
    return { confidence: normalize(avg), source: 'scorecard_average' };
  }
  return { confidence: 0.5, source: 'default' };
}

function extractWinProbability(
  manager: any,
  reportCalibration?: ProbabilityCalibrationResult | null
): {
  winProbability: number | null;
  source: string | null;
  probabilityCalibration: ProbabilityCalibrationResult;
} | null {
  const marker = readProbabilityCalibrationMarker(reportCalibration);
  if (!manager || typeof manager !== 'object') {
    if (!reportCalibration) return null;
    return {
      winProbability: null,
      source: null,
      probabilityCalibration:
        marker ?? unavailableProbabilityCalibration(null, 0, 'calibration_state_missing'),
    };
  }
  const meta = manager.metadata && typeof manager.metadata === 'object' ? manager.metadata : {};
  const candidates: Array<[unknown, string]> = [
    [manager.winProbability, 'manager.winProbability'],
    [manager.win_probability, 'manager.win_probability'],
    [manager.parlayWinProbability, 'manager.parlayWinProbability'],
    [manager.parlay_win_probability, 'manager.parlay_win_probability'],
    [manager.probability, 'manager.probability'],
    [meta.winProbability, 'manager.metadata.winProbability'],
    [meta.win_probability, 'manager.metadata.win_probability'],
    [meta.parlayWinProbability, 'manager.metadata.parlayWinProbability'],
    [meta.parlay_win_probability, 'manager.metadata.parlay_win_probability'],
    [meta.probability, 'manager.metadata.probability'],
  ];
  let sawInvalid = false;
  for (const [raw, source] of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const winProbability = normalizeWinProbability(raw);
    if (winProbability !== null) {
      const probabilityCalibration =
        marker ?? unavailableProbabilityCalibration(winProbability, 0, 'calibration_state_missing');
      const calibratedValue =
        probabilityCalibration.status === 'calibrated'
          ? probabilityCalibration.calibratedProbability
          : probabilityCalibration.rawProbability;
      return {
        winProbability: calibratedValue ?? null,
        source,
        probabilityCalibration,
      };
    }
    sawInvalid = true;
  }
  const probabilityCalibration =
    marker ??
    unavailableProbabilityCalibration(
      null,
      0,
      sawInvalid ? 'win_probability_out_of_range' : 'missing_win_probability'
    );
  return {
    winProbability: null,
    source: null,
    probabilityCalibration,
  };
}

function extractManagerPicks(manager: any): Array<{
  rowId: string;
  reason: string | null;
  isSteamMove: boolean | null;
  steamDirection: string | null;
}> {
  const picks = Array.isArray(manager?.picks) ? manager.picks : [];
  const out: Array<{
    rowId: string;
    reason: string | null;
    isSteamMove: boolean | null;
    steamDirection: string | null;
  }> = [];
  for (const pick of picks) {
    if (typeof pick === 'string') {
      const rowMatch = pick.match(/\bR\d+\b/i);
      out.push({
        rowId: rowMatch ? rowMatch[0].toUpperCase() : '',
        reason: null,
        isSteamMove: null,
        steamDirection: null,
      });
      continue;
    }
    if (!pick || typeof pick !== 'object') {
      out.push({ rowId: '', reason: null, isSteamMove: null, steamDirection: null });
      continue;
    }
    const rawRow = pick.row ?? pick.rowId ?? pick.row_id;
    let rowId = typeof rawRow === 'string' ? rawRow.trim().toUpperCase() : '';
    if (!/^R\d+$/.test(rowId)) {
      const text = [pick.text, pick.selection, pick.side, pick.pick, pick.note].filter((v) => typeof v === 'string').join(' ');
      const rowMatch = text.match(/\bR\d+\b/i);
      rowId = rowMatch ? rowMatch[0].toUpperCase() : '';
    }
    const reasons = [pick.reason, pick.pickReason, pick.rationale, pick.note].flatMap((value) => {
      if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
      return typeof value === 'string' && value.trim() ? [value.trim()] : [];
    });
    if (Array.isArray(pick.reasons)) reasons.push(...pick.reasons.map((v: unknown) => String(v).trim()).filter(Boolean));
    const rawSteamMove = pick.isSteamMove ?? pick.is_steam_move;
    const isSteamMove = typeof rawSteamMove === 'boolean' ? rawSteamMove : null;
    const rawSteamDirection = pick.steamDirection ?? pick.steam_direction;
    const steamDirection =
      typeof rawSteamDirection === 'string' && rawSteamDirection.trim()
        ? rawSteamDirection.trim()
        : null;
    out.push({
      rowId,
      reason: reasons.length > 0 ? reasons.join(' | ') : null,
      isSteamMove,
      steamDirection,
    });
  }
  return out;
}

function escapeLessonIdRegex(id: string): string {
  return String(id || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lessonIdPattern(id: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_-])${escapeLessonIdRegex(id)}([^A-Za-z0-9_-]|$)`);
}

function safeJsonText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function extractLessonCitations(manager: any, lessons: LessonsDocument | null | undefined): ShadowLessonCitation[] {
  if (!lessons || !manager) return [];
  const haystack = safeJsonText(manager);
  const citations: ShadowLessonCitation[] = [];
  for (const rule of lessons.rules) {
    if (lessonIdPattern(rule.id).test(haystack)) {
      citations.push({ id: rule.id, kind: 'rule', text: rule.text });
    }
  }
  for (const obs of lessons.observations) {
    if (lessonIdPattern(obs.id).test(haystack)) {
      citations.push({ id: obs.id, kind: 'observation', text: obs.text });
    }
  }
  return citations;
}

function managerEvidenceTextFromReport(report: ShadowRunReport): string | null {
  const parts: string[] = [];
  if (report.finalManagerResult !== undefined && report.finalManagerResult !== null) {
    const resultText = safeJsonText(report.finalManagerResult);
    if (resultText.trim()) parts.push(resultText);
  }
  const managerSeat = Array.isArray(report.seats)
    ? report.seats.find((seat) => seat?.seat === 'manager')
    : undefined;
  if (managerSeat) {
    const parsedText = safeJsonText(managerSeat.parsedJson);
    if (parsedText.trim()) parts.push(parsedText);
    if (typeof managerSeat.rawText === 'string' && managerSeat.rawText.trim()) {
      parts.push(managerSeat.rawText);
    }
  }
  const joined = parts.join('\n').trim();
  return joined || null;
}

function lessonsAppliedFromReport(report: ShadowRunReport): ShadowLessonApplied[] {
  const all = [...(report.lessons?.rulesApplied || []), ...(report.lessons?.observationsApplied || [])];
  if (all.length === 0) return [];
  const evidenceText = managerEvidenceTextFromReport(report);
  // Backward safety: reports with no manager evidence keep the full prompt-context list.
  if (evidenceText === null) return all;
  return all.filter((lesson) => Boolean(lesson?.id) && lessonIdPattern(String(lesson.id)).test(evidenceText));
}

export function assertDateString(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid --date "${date}"; expected YYYY-MM-DD`);
  }
}

export interface BuildLockedPickParams {
  report: ShadowRunReport;
  snapshot: ShadowSnapshot;
  date: string;
  lessons?: LessonsDocument | null;
  now?: Date;
  reportFile?: string;
}

function canonicalLegPart(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function criticNotesByRow(report: ShadowRunReport): Map<string, string> {
  const notes = new Map<string, string>();
  const criticSeat = report.seats.find((seat) => seat.seat === 'critic');
  const sources = [criticSeat?.rawVerdicts, (criticSeat?.parsedJson as any)?.verdicts];
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.verdict !== 'approve' && entry.verdict !== 'risk' && entry.verdict !== undefined) continue;
      const row = String(entry.row || '').trim().toUpperCase();
      const note = String(entry.note || entry.reason || '').replace(/\s+/g, ' ').trim();
      if (row && note && !notes.has(row)) notes.set(row, note);
    }
  }
  return notes;
}

function criticRiskNotesByRow(report: ShadowRunReport): Map<string, string> {
  const notes = new Map<string, string>();
  const criticSeat = report.seats.find((seat) => seat.seat === 'critic');
  const sources = [criticSeat?.rawVerdicts, (criticSeat?.parsedJson as any)?.verdicts];
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (!entry || typeof entry !== 'object' || entry.verdict !== 'risk') continue;
      const row = String(entry.row || '').trim().toUpperCase();
      const note = String(entry.note || entry.reason || '').replace(/\s+/g, ' ').trim();
      if (row && note && !notes.has(row)) notes.set(row, note);
    }
  }
  return notes;
}

function buildReasoningFromLegs(legs: ShadowPickLeg[], criticNotes: Map<string, string>): string {
  return legs.map((leg) => {
    const managerReason = String(leg.pickReason || '').replace(/\s+/g, ' ').trim();
    const criticNote = criticNotes.get(leg.rowId.toUpperCase()) || '';
    const parts: string[] = [];
    if (managerReason && !/^Critic-approved row\b/i.test(managerReason)) parts.push(managerReason);
    if (criticNote && !parts.some((part) => part.toLowerCase().includes(criticNote.toLowerCase()))) {
      parts.push(criticNote);
    }
    return `${leg.rowId} (${leg.optionText}): ${parts.join('; ') || 'Critic-approved leg'}`;
  }).join(' | ');
}

function selectPickReasoning(
  manager: any,
  legs: ShadowPickLeg[],
  criticNotes: Map<string, string>,
  criticRiskNotes: Map<string, string>
): string {
  const selectedRows = legs.map((leg) => leg.rowId.toUpperCase());
  const selectedSet = new Set(selectedRows);
  const candidates = [manager?.summary, manager?.analysis, manager?.reason]
    .map((value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''))
    .filter(Boolean);
  for (const candidate of candidates) {
    const mentionedRows = Array.from(candidate.matchAll(/\bR\d+\b/gi), (match) => match[0].toUpperCase());
    const hasForeignRow = mentionedRows.some((row) => !selectedSet.has(row));
    const namesAllSelected = selectedRows.every((row) => mentionedRows.includes(row));
    if (!hasForeignRow && namesAllSelected) {
      const riskCaveats = legs
        .map((leg) => ({ rowId: leg.rowId.toUpperCase(), note: criticRiskNotes.get(leg.rowId.toUpperCase()) || '' }))
        .filter(({ note }) => note && !candidate.toLowerCase().includes(note.toLowerCase()))
        .map(({ rowId, note }) => `${rowId} risk caveat: ${note}`);
      return riskCaveats.length > 0 ? `${candidate} | ${riskCaveats.join('; ')}` : candidate;
    }
  }
  return buildReasoningFromLegs(legs, criticNotes);
}

function canonicalLegIdentity(leg: Pick<ShadowPickLeg, 'eventId' | 'market' | 'selection'>): string {
  return [canonicalLegPart(leg.eventId), canonicalLegPart(leg.market), canonicalLegPart(leg.selection)].join('|');
}

export function buildLockedPick(params: BuildLockedPickParams): ShadowLockedPick {
  const { report, snapshot, date, lessons, reportFile } = params;
  assertDateString(date);
  assertShadowSnapshotContextComplete(snapshot);
  const lockNow =
    params.now instanceof Date && Number.isFinite(params.now.getTime()) ? params.now : new Date(Date.now());
  const lockReferenceMs = lockNow.getTime();
  const lockedAt = lockNow.toISOString();
  const manager = report.finalManagerResult as any;
  const snapshotKey = snapshot.snapshotId || 'slate';
  const pickId = `${date}:${snapshotKey}`;
  const lessonsApplied = lessonsAppliedFromReport(report);
  const lessonCitations = extractLessonCitations(manager, lessons);
  const managerReported = extractManagerReported(manager);

  const base = {
    tool: 'shadow-swarm-daily-pick' as const,
    pickId,
    date,
    snapshotId: snapshot.snapshotId,
    runId: report.runId,
    lockedAt,
    finalStatus: report.finalStatus,
    lessonsHash: lessons?.hash ?? null,
    lessonsVersion: lessons?.version ?? null,
    lessonsApplied,
    managerReported,
    ...(reportFile ? { sourceReportFile: reportFile } : {}),
  };

  const consensus = report.consensus;
  const approvedRowCount =
    typeof consensus?.approvedRowCount === 'number'
      ? consensus.approvedRowCount
      : (Array.isArray(consensus?.approvedRowIds) ? consensus.approvedRowIds.length : null);
  const managerPicksPreview = extractManagerPicks(manager);
  const offeredLegCount = approvedRowCount ?? managerPicksPreview.length;
  const targetLegs = consensus?.targetLegCount ?? SHADOW_DAILY_PARLAY_LEGS;
  const requestedLegCount = consensus?.requestedLegCount ?? targetLegs;

  const makeNoPlay = (
    reason: string,
    reasoning?: string,
    probabilityCalibration: ProbabilityCalibrationResult | null = report.probabilityCalibration ?? null
  ): ShadowLockedPick => ({
    ...base,
    status: 'no_play',
    noPlayReason: reason,
    reasoning: reasoning || reason,
    stake: { units: 0, source: 'default' },
    confidence: 0,
    confidenceSource: 'no_play',
    winProbability: null,
    winProbabilitySource: null,
    ...(probabilityCalibration ? { probabilityCalibration } : {}),
    legs: [],
    parlay: { legCount: 0, decimalOdds: null, americanOdds: null },
    legsOffered: offeredLegCount,
    legsPassed: 0,
    legCountReason: `no_play: 0 of ${offeredLegCount} offered leg(s) passed; ${reason}`,
    lessonCitations,
  });

  const namedNoPlayPrefixes = [SHADOW_INSUFFICIENT_APPROVED_LEGS, 'manager_unapproved_pick', 'no_gate_eligible_rows'];
  const namedNoPlayReason = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    return namedNoPlayPrefixes.some((prefix) => trimmed.startsWith(prefix)) ? trimmed : '';
  };
  const reasonSummary = typeof manager?.summary === 'string' && manager.summary.trim()
    ? manager.summary.trim()
    : undefined;
  const managerSeat = (report.seats || []).find((seat) => seat.seat === 'manager');
  const managerValid =
    Boolean(manager && typeof manager === 'object' && !Array.isArray(manager)) &&
    managerSeat?.status !== 'error' &&
    managerSeat?.status !== 'invalid' &&
    managerSeat?.status !== 'skipped' &&
    managerSeat?.validation?.ok !== false;
  const managerStatus = typeof manager?.status === 'string' ? manager.status.trim() : '';
  const managerReason = typeof manager?.reason === 'string' ? manager.reason.trim() : '';
  const withManagerStatus = (value: string, status: string): string => {
    const label = status || 'no_play';
    return value.includes(`status=${label}`) ? value : `${value} (manager status=${label})`;
  };
  const namedInsufficientReason =
    namedNoPlayReason(report.consensus?.noPlayReason) ||
    namedNoPlayReason(manager?.reason);
  if (namedInsufficientReason) {
    const namedWithStatus = withManagerStatus(namedInsufficientReason, managerStatus);
    return makeNoPlay(namedWithStatus, reasonSummary);
  }
  const managerAnsweredNoPlay =
    managerValid &&
    (managerStatus.toLowerCase() === 'no_play' ||
      manager?.wageringPass === true ||
      manager?.pass === true ||
      (Array.isArray(manager?.picks) && manager.picks.length === 0));
  if (managerAnsweredNoPlay) {
    const statusLabel = managerStatus || 'no_play';
    const wordForWord = managerReason
      ? withManagerStatus(managerReason, statusLabel)
      : `manager ${statusLabel} (status=${statusLabel})`;
    return makeNoPlay(wordForWord, wordForWord);
  }
  if (report.finalStatus !== 'ok' || !managerValid) {
    const exhaustedSeat = (report.seats || []).find(
      (seat) =>
        seat.errorCode === ALL_PROVIDERS_EXHAUSTED_OUTCOME ||
        (typeof seat.error === 'string' && seat.error.startsWith(`${ALL_PROVIDERS_EXHAUSTED_OUTCOME}:`))
    );
    if (exhaustedSeat) {
      return makeNoPlay(
        exhaustedSeat.error || `${ALL_PROVIDERS_EXHAUSTED_OUTCOME}: ${exhaustedSeat.seat} providers exhausted`,
        typeof manager?.summary === 'string' ? manager.summary : undefined
      );
    }
    return makeNoPlay(
      `seat run ended ${report.finalStatus}; no valid ManagerResponse for a 3-leg parlay`,
      typeof manager?.summary === 'string' ? manager.summary : undefined
    );
  }
  const managerStatusLower = String(manager.status || '').toLowerCase();
  if (manager.wageringPass === true || manager.pass === true || managerStatusLower === 'no_play') {
    const statusLabel = managerStatus || 'no_play';
    const wordForWord = managerReason
      ? withManagerStatus(managerReason, statusLabel)
      : `manager ${statusLabel} (status=${statusLabel})`;
    return makeNoPlay(wordForWord, wordForWord);
  }
  if (approvedRowCount !== null && approvedRowCount < targetLegs) {
    return makeNoPlay(
      `${SHADOW_INSUFFICIENT_APPROVED_LEGS}: ${approvedRowCount} approved row(s) available; ${targetLegs} legs required`,
      reasonSummary
    );
  }

  const explicitWinProbability = extractWinProbability(manager, report.probabilityCalibration);
  const probabilityCalibration = explicitWinProbability?.probabilityCalibration ?? report.probabilityCalibration ?? null;
  const statedWinProbability = explicitWinProbability?.winProbability ?? null;
  if (statedWinProbability === null) {
    const outOfRange = probabilityCalibration?.reason === 'win_probability_out_of_range';
    return makeNoPlay(
      outOfRange
        ? 'win_probability_out_of_range: manager winProbability is outside 0..1'
        : 'win_probability_missing: manager output has no stated win probability',
      reasonSummary,
      probabilityCalibration
    );
  }

  const managerPicks = managerPicksPreview;
  if (managerPicks.length !== targetLegs) {
    return makeNoPlay(
      `manager produced ${managerPicks.length} pick(s); a locked daily pick requires exactly ${targetLegs} legs`,
      reasonSummary
    );
  }
  if (managerPicks.some((pick) => !pick.rowId)) {
    return makeNoPlay(
      `manager pick is missing a row id; cannot map all ${targetLegs} legs to snapshot rows`,
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }
  const rowIds = managerPicks.map((pick) => pick.rowId);
  if (new Set(rowIds).size !== rowIds.length) {
    return makeNoPlay(
      `manager picks repeat a row id (duplicate leg); a ${targetLegs}-leg parlay needs ${targetLegs} distinct legs`,
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }

  const headers = parseGameHeaders(snapshot.data, undefined);
  const catalog = buildRowCatalog(snapshot.data, {
    slateDate: date,
    referenceTimeMs: lockReferenceMs,
  });
  const headerByEvent = new Map(
    headers.map((header) => [String(header.eventId || '').toLowerCase(), header] as const)
  );
  const dossierEntries = parseSnapshotUnifiedDossier(snapshot.data);
  const dossierByEvent = new Map(
    dossierEntries.map((entry) => [String(entry.eventId || '').toLowerCase(), entry] as const)
  );
  const reportedLineChecks = new Map<string, ShadowCriticLineCheck>();
  const criticSeat = (report.seats || []).find((seat) => seat?.seat === 'critic');
  for (const task of criticSeat?.criticTask || []) {
    if (task?.row && task.lineCheck) {
      reportedLineChecks.set(String(task.row).trim().toUpperCase(), task.lineCheck);
    }
  }
  const lockRejectedLineStatuses = new Set<ShadowCriticLineCheck['status']>([
    'stale_line_mismatch',
    'stale_line_missing',
    'stale_line_age_unavailable',
  ]);
  const legs: ShadowPickLeg[] = [];
  const engineLegs: EngineVetoLegInput[] = [];
  const staleLegs: string[] = [];
  for (const pick of managerPicks) {
    const entry = catalog.get(pick.rowId);
    if (!entry) {
      return makeNoPlay(
        `manager pick row ${pick.rowId} is not present in the snapshot slate rows`,
        typeof manager.summary === 'string' ? manager.summary.trim() : undefined
      );
    }
    engineLegs.push({
      rowId: entry.rowId,
      eventId: entry.eventId,
      market: entry.market,
      selection: entry.selection,
      oddsAmerican: entry.oddsAmerican,
      ...(pick.isSteamMove !== null ? { isSteamMove: pick.isSteamMove } : {}),
      ...(pick.steamDirection ? { steamDirection: pick.steamDirection } : {}),
    });
    const lineFreshness = entry.lineFreshness || null;
    if (lineFreshness?.stale) {
      const ageText =
        lineFreshness.ageMinutes !== null
          ? `${lineFreshness.ageMinutes}m`
          : SHADOW_LINE_FRESHNESS_AGE_UNAVAILABLE;
      staleLegs.push(`${entry.rowId} age=${ageText} status=${lineFreshness.ageStatus} (${lineFreshness.reason})`);
    }
    const eventKey = String(entry.eventId || '').toLowerCase();
    const snapshotLineCheck = buildCriticLineCheck({
      row: entry.rowId,
      label: entry.optionText,
      marketKind: String(entry.market || '').toLowerCase(),
      side: String(entry.selection || ''),
      header: eventKey ? headerByEvent.get(eventKey) : undefined,
      entry: eventKey ? dossierByEvent.get(eventKey) : undefined,
      freshness: lineFreshness,
      referenceTimeMs: lockReferenceMs,
      slateDate: date,
    });
    const reportedLineCheck = reportedLineChecks.get(entry.rowId.toUpperCase());
    const seenLineStatuses = new Set<string>();
    for (const check of [snapshotLineCheck, reportedLineCheck]) {
      if (!check || !lockRejectedLineStatuses.has(check.status) || seenLineStatuses.has(check.status)) continue;
      seenLineStatuses.add(check.status);
      const alreadyRecorded = staleLegs.some(
        (item) => item.startsWith(`${entry.rowId} `) && item.includes(check.status)
      );
      if (!alreadyRecorded) {
        staleLegs.push(`${entry.rowId} line check ${check.status} (${check.reason})`);
      }
    }
    legs.push({
      rowId: entry.rowId,
      eventId: entry.eventId,
      sport: entry.sport,
      matchup: entry.matchup,
      optionText: entry.optionText,
      market: entry.market,
      selection: entry.selection,
      line: entry.line,
      oddsAmerican: entry.oddsAmerican,
      oddsDecimal: entry.oddsDecimal,
      pickReason: pick.reason || `Critic-approved row ${entry.rowId}`,
      lineFreshness,
      lineMovement: entry.lineMovement || null,
      ...(pick.isSteamMove !== null ? { isSteamMove: pick.isSteamMove } : {}),
      ...(pick.steamDirection ? { steamDirection: pick.steamDirection } : {}),
    });
  }
  if (staleLegs.length > 0) {
    return makeNoPlay(
      `stale_leg_line: ${staleLegs.join('; ')}`,
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }
  const movementByRow = new Map<string, RowLineMovement>();
  for (const entry of catalog.values()) {
    if (entry.lineMovement) movementByRow.set(entry.rowId.toUpperCase(), entry.lineMovement);
  }
  const engineVeto = applyEngineVetoRules({
    legs: engineLegs,
    rowMath: snapshot.rowMath ?? null,
    snapshotData: snapshot.data,
    movementsByRow: movementByRow,
    now: lockNow,
  });
  if (engineVeto.failure) {
    return makeNoPlay(
      engineVeto.failure,
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }
  const checkedLegs: ShadowPickLeg[] = legs.map((leg) => {
    const skipped = engineVeto.skippedChecksByRow[leg.rowId];
    return skipped && skipped.length > 0 ? { ...leg, skippedChecks: skipped } : leg;
  });

  const eventIds = checkedLegs.map((leg) => leg.eventId);
  if (headers.length > 0 && eventIds.some((id) => !id)) {
    return makeNoPlay(
      'one or more picked rows could not be mapped to a snapshot event; refusing to lock an ambiguous parlay',
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }
  const legIdentities = checkedLegs.map((leg) => canonicalLegIdentity(leg));
  if (new Set(legIdentities).size !== legIdentities.length) {
    return makeNoPlay(
      `duplicate leg detected (same event, market, and selection); a ${targetLegs}-leg parlay needs ${targetLegs} unique legs`,
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }
  const canonicalEvents = eventIds
    .filter((id): id is string => Boolean(id && id.trim()))
    .map((id) => canonicalLegPart(id));
  if (new Set(canonicalEvents).size !== canonicalEvents.length) {
    return makeNoPlay(
      `picked legs share an event; a ${targetLegs}-leg parlay needs ${targetLegs} distinct games`,
      typeof manager.summary === 'string' ? manager.summary.trim() : undefined
    );
  }

  const stake = extractStake(manager);
  const { confidence, source: confidenceSource } = extractConfidence(manager, report);
  let parlayDecimalOdds: number | null = null;
  if (checkedLegs.every((leg) => leg.oddsDecimal !== null)) {
    parlayDecimalOdds = roundTo(
      checkedLegs.reduce((product, leg) => product * (leg.oddsDecimal as number), 1),
      4
    );
  }
  const reasoning = selectPickReasoning(
    manager,
    checkedLegs,
    criticNotesByRow(report),
    criticRiskNotesByRow(report)
  );
  const adaptiveReduced =
    consensus?.adaptiveLegCount === true || requestedLegCount > targetLegs;
  const legCountReason = adaptiveReduced
    ? `adaptive_leg_count: ${offeredLegCount} leg(s) offered; ${checkedLegs.length} passed; locked ${checkedLegs.length}-leg ticket (requested ${requestedLegCount}, adaptive target ${targetLegs})`
    : `leg_count: ${offeredLegCount} leg(s) offered; ${checkedLegs.length} passed; locked ${checkedLegs.length}-leg ticket (target ${targetLegs})`;

  return {
    ...base,
    status: 'locked',
    reasoning,
    stake,
    confidence,
    confidenceSource,
    winProbability: statedWinProbability,
    winProbabilitySource: explicitWinProbability?.source ?? null,
    probabilityCalibration,
    legs: checkedLegs,
    parlay: {
      legCount: checkedLegs.length,
      decimalOdds: parlayDecimalOdds,
      americanOdds: decimalToAmerican(parlayDecimalOdds),
    },
    legsOffered: offeredLegCount,
    legsPassed: checkedLegs.length,
    legCountReason,
    lessonCitations,
  };
}

export function buildNoPlayPick(params: {
  date: string;
  reason: string;
  snapshotId?: string | null;
  runId?: string | null;
  lessons?: LessonsDocument | null;
  now?: Date;
  pickId?: string;
}): ShadowLockedPick {
  assertDateString(params.date);
  const reason = String(params.reason || '').trim() || 'no play recorded';
  const lockedAt = (params.now || new Date()).toISOString();
  return {
    tool: 'shadow-swarm-daily-pick',
    pickId: params.pickId || `${params.date}:no_play`,
    date: params.date,
    snapshotId: params.snapshotId ?? null,
    runId: params.runId || `no-play-${params.date}`,
    lockedAt,
    finalStatus: 'no_play',
    status: 'no_play',
    noPlayReason: reason,
    reasoning: reason,
    stake: { units: 0, source: 'default' },
    confidence: 0,
    confidenceSource: 'no_play',
    winProbability: null,
    winProbabilitySource: null,
    legs: [],
    parlay: { legCount: 0, decimalOdds: null, americanOdds: null },
    legsOffered: 0,
    legsPassed: 0,
    legCountReason: `no_play: ${reason}`,
    lessonCitations: [],
    lessonsApplied: [],
    lessonsHash: params.lessons?.hash ?? null,
    lessonsVersion: params.lessons?.version ?? null,
    managerReported: { dataIgnored: [], missingData: [], nextChanges: [] },
  };
}

export function formatPickLogLine(pick: ShadowLockedPick): string {
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
  if (pick.status === 'no_play') {
    return `- ${pick.date} | NO_PLAY | ${pick.pickId} | reason: ${clean(pick.noPlayReason || pick.reasoning)}`;
  }
  const legs = pick.legs.map((leg) => `${leg.rowId} ${leg.optionText}`).join(' + ');
  const citations = pick.lessonCitations.map((c) => c.id).join(', ') || 'none';
  const reasoning = clean(pick.reasoning).slice(0, 180);
  return `- ${pick.date} | LOCKED | ${pick.pickId} | ${legs} | stake: ${pick.stake.units}u | confidence: ${pick.confidence} | winProbability: ${pick.winProbability} | lessons: ${citations} | ${reasoning}`;
}

export function dateDirFor(runsDir: string, date: string): string {
  assertDateString(date);
  return path.join(path.resolve(runsDir), date);
}

export function pickPathFor(runsDir: string, date: string): string {
  return path.join(dateDirFor(runsDir, date), 'pick.json');
}

export async function assertPickNotLocked(runsDir: string, date: string): Promise<void> {
  const pickPath = pickPathFor(runsDir, date);
  try {
    await access(pickPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  throw new Error(`Locked pick already exists at ${pickPath}; refusing to overwrite it.`);
}

export async function writeLockedPickExclusive(
  runsDir: string,
  date: string,
  pick: ShadowLockedPick
): Promise<string> {
  const dir = dateDirFor(runsDir, date);
  await mkdir(dir, { recursive: true });
  const pickPath = path.join(dir, 'pick.json');
  try {
    await writeFile(pickPath, `${JSON.stringify(pick, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      throw new Error(`Locked pick already exists at ${pickPath}; refusing to overwrite it.`);
    }
    throw err;
  }
  return pickPath;
}

export async function appendPickLogEntry(params: {
  runsDir: string;
  date: string;
  pick: ShadowLockedPick;
  lessonsPath?: string | null;
}): Promise<string> {
  const { runsDir, date, pick, lessonsPath } = params;
  const line = formatPickLogLine(pick);
  if (lessonsPath) {
    const doc = await loadLessonsDocument(lessonsPath);
    const updated = appendPickLogLineToText(doc.rawText, date, line);
    await writeLessonsTextSafely(lessonsPath, updated);
    return path.resolve(lessonsPath);
  }
  const dir = dateDirFor(runsDir, date);
  await mkdir(dir, { recursive: true });
  const logPath = path.join(dir, 'pick-log.md');
  let raw = '# Shadow Pick Log\n';
  try {
    raw = await readFile(logPath, 'utf8');
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const updated = appendPickLogLineToText(raw, date, line);
  await writeFile(logPath, updated.endsWith('\n') ? updated : `${updated}\n`, 'utf8');
  return logPath;
}

export async function lockDailyPick(params: {
  runsDir: string;
  date: string;
  pick: ShadowLockedPick;
  lessonsPath?: string | null;
}): Promise<{ pickPath: string; logPath: string }> {
  const pickPath = await writeLockedPickExclusive(params.runsDir, params.date, params.pick);
  const logPath = await appendPickLogEntry({
    runsDir: params.runsDir,
    date: params.date,
    pick: params.pick,
    lessonsPath: params.lessonsPath,
  });
  return { pickPath, logPath };
}
