import { z } from 'zod';
import {
  checkPickRowSideBinding,
  hydratePickFromBoundRow,
  type RowOptionEntry,
} from '../../src/swarm/tools/marketRowBinding.ts';
import { ScorecardRowIdSchema } from '../../src/swarm/types.ts';
import { parseStrictJsonObject } from '../../src/swarm/parser.ts';
import {
  applyProbabilityCalibration,
  readProbabilityCalibrationMarker,
  unavailableProbabilityCalibration,
  type CalibrationFit,
  type ProbabilityCalibrationResult,
} from '../../src/swarm/feedback/probabilityCalibration.ts';
import type {
  ShadowCriticLineCheck,
  ShadowCriticLineGuardAdjustment,
  ShadowCriticRowTaskEntry,
  ShadowCriticVerdict,
  ShadowCriticVerdictCounts,
  ShadowCriticVerdictScorecard,
} from './types.ts';
import type { EngineVetoLegResult } from './engineVeto.ts';

export interface AnalystOverlap {
  count: number;
  rows: string[];
  a1Rows: string[];
  a2Rows: string[];
}

export type CriticViolationCode =
  | 'INVALID_ROW_ID'
  | 'UNCITED_ROW'
  | 'MISSING_ROW_VERDICT'
  | 'DUPLICATE_ROW_VERDICT'
  | 'VERDICT_ROW_ORDER_MISMATCH'
  | 'LEGACY_ROW_MISMATCH'
  | 'LABEL_SIDE_MISMATCH'
  | 'MISSING_ROW_RISK'
  | 'SCHEMA_VALIDATION_FAILED';

export const CRITIC_VERDICT_NOTE_MAX_CHARS = 120;
export const CriticRowVerdictSchema = z.object({
  row: ScorecardRowIdSchema,
  verdict: z.enum(['approve', 'veto', 'risk']),
  note: z.string().min(1).max(CRITIC_VERDICT_NOTE_MAX_CHARS),
}).strict();

export const CriticVerdictScorecardSchema = z.object({
  seat: z.string().min(1),
  verdicts: z.array(CriticRowVerdictSchema),
  key_risk: z.string().max(CRITIC_VERDICT_NOTE_MAX_CHARS).optional(),
  confidence: z.number().min(0).max(1).optional(),
  status: z.enum(['ok', 'no_play']).optional(),
}).strict();

export interface CriticContractViolation {
  code: CriticViolationCode;
  message: string;
  rows?: string[];
}

export interface CriticContractResult {
  ok: boolean;
  errors: string[];
  violations: CriticContractViolation[];
}

export const SHADOW_NO_APPROVED_ROWS_REASON = 'No Critic-approved rows are available; NO_PLAY.';
export const SHADOW_DAILY_PARLAY_LEGS = 3;
export const SHADOW_INSUFFICIENT_APPROVED_LEGS = 'insufficient_approved_legs';
export const SHADOW_ADAPTIVE_LEG_COUNT_ENV = 'SHADOW_ADAPTIVE_LEG_COUNT';
export const SHADOW_ADAPTIVE_LEG_COUNT_REASON = 'adaptive_leg_count';

/** Default on for the shadow path; explicit 0/false/off/no keeps the legacy 3-leg requirement. */
export function isShadowAdaptiveLegCountEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env[SHADOW_ADAPTIVE_LEG_COUNT_ENV];
  if (raw === undefined || String(raw).trim() === '') return true;
  return !/^(?:0|false|off|no)$/i.test(String(raw).trim());
}

/** Drops the target leg count to the approved row count (minimum 1) when adaptive is on. */
export function resolveAdaptiveTargetLegCount(params: {
  requestedLegs?: number | null;
  approvedRowCount: number;
  adaptiveEnabled: boolean;
}): number | null {
  const requested = params.requestedLegs;
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return null;
  const base = Math.floor(requested);
  if (!params.adaptiveEnabled || params.approvedRowCount <= 0) return base;
  return Math.max(1, Math.min(base, params.approvedRowCount));
}

export interface ManagerRejectedPick {
  row: string | null;
  reason: string;
}

export interface ManagerContractResult {
  approvedRowIds: string[];
  criticBlanketVeto: boolean;
  overlapCount: number;
  approvedRowCount: number;
  selectedLegCount: number;
  selectedRowIds: string[];
  targetLegCount: number | null;
  legCountReason: 'insufficient_approved_legs' | 'manager_unapproved_pick' | 'adaptive_leg_count' | null;
  rejectedPicks: ManagerRejectedPick[];
  rejectedPickIds: ManagerRejectedPick[];
  consensusClaimRejected: boolean;
  consensusClaim: string | null;
  probabilityCalibration: ProbabilityCalibrationResult | null;
  errors: string[];
}

/** Parses "3-leg" / "3 legs" from the task or user prompt; null when absent. */
export function parseTargetLegCount(task?: string | null, userPrompt?: string | null): number | null {
  const text = `${task || ''} ${userPrompt || ''}`;
  const match = text.match(/\b(\d+)\s*[- ]?\s*leg(?:s)?\b/i);
  if (!match) return null;
  const count = Number(match[1]);
  return Number.isInteger(count) && count >= 1 && count <= 20 ? count : null;
}

/** Required Manager parlay probability rule, shared by single-call and paged prompts. */
export const MANAGER_WIN_PROBABILITY_INSTRUCTION =
  'Required field winProbability (0 to 1) to lock a parlay ticket: your honest estimate that the selected parlay wins. It is not confidence. A missing or out-of-range value blocks the lock (win_probability_missing / win_probability_out_of_range). Use null only when passing.';

/** Prompt rule shared by the single-call and paged shadow Manager. */
export function buildManagerTargetLegInstruction(targetLegs: number): string {
  const count = Math.max(1, Math.floor(targetLegs));
  return `Final ticket leg count: exactly ${count} leg(s). Return ONE final ManagerResponse ticket for the whole request, not one pick per page and not a candidate list. Order the legs. Each leg must cite a Critic-approved row id and include side, odds, and a reason; a Critic risk-flagged row is pickable, and its risk caveat must stay in the leg reason. Only rows listed under Critic-approved rows are pickable; never pick a row from the full board unless it is in that list. ${MANAGER_WIN_PROBABILITY_INSTRUCTION} If fewer than ${count} Critic-approved rows exist, pass with picks: [] and reason "${SHADOW_INSUFFICIENT_APPROVED_LEGS}".`;
}

function rowNumber(row: string): number {
  return Number(row.slice(1)) || 0;
}

function sortRows(rows: Iterable<string>): string[] {
  return Array.from(new Set(rows)).sort((a, b) => rowNumber(a) - rowNumber(b));
}

export function normalizeRowId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const match = value.match(/\b(R\d+)\b/i);
    return match?.[1]?.toUpperCase();
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of ['row', 'rowId', 'id']) {
      const normalized = normalizeRowId(obj[key]);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

/** Rows cited by an analyst scorecard (picks plus parlay legs). */
export function collectScorecardRowIds(scorecard: any): string[] {
  if (!scorecard || typeof scorecard !== 'object') return [];
  const rows = new Set<string>();
  for (const pick of Array.isArray(scorecard.picks) ? scorecard.picks : []) {
    const rowId = normalizeRowId(pick);
    if (rowId) rows.add(rowId);
  }
  for (const row of Array.isArray(scorecard.parlay?.rows) ? scorecard.parlay.rows : []) {
    const rowId = normalizeRowId(row);
    if (rowId) rows.add(rowId);
  }
  return sortRows(rows);
}

/** Row overlap between the two analyst scorecards (a1 and a2). */
export function computeAnalystOverlap(a1Scorecard: any, a2Scorecard: any): AnalystOverlap {
  const a1Rows = collectScorecardRowIds(a1Scorecard);
  const a2Rows = collectScorecardRowIds(a2Scorecard);
  const a2Set = new Set(a2Rows);
  const rows = a1Rows.filter((row) => a2Set.has(row));
  return { count: rows.length, rows, a1Rows, a2Rows };
}

function cleanReason(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function fallbackMarketFromLabel(text: string): string | undefined {
  if (/^\s*(?:ML|MONEYLINE|H2H)\b/i.test(text)) return 'moneyline';
  if (/^\s*(?:TOT|TOTAL|O\/U|OVER|UNDER)\b/i.test(text)) return 'total';
  if (/^\s*(?:SPR|SPREAD)\b/i.test(text)) return 'spread';
  if (/[+-]\d+(?:\.\d+)?/.test(text) && !/\b(?:ml|h2h|moneyline)\b/i.test(text)) return 'spread';
  if (/\b(?:ml|h2h|moneyline)\b/i.test(text)) return 'moneyline';
  return undefined;
}

function fallbackSideFromLabel(text: string): string | undefined {
  const ou = text.match(/\b(over|under|o|u)\s*\d/i);
  if (ou) return /^o/i.test(ou[1] || '') ? 'over' : 'under';
  return text
    .replace(/^\s*(?:SPR|SPREAD|ML|MONEYLINE|H2H|TOT|TOTAL)\s*/i, '')
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/\s*[+-]?\d+(?:\.\d+)?\s*$/g, '')
    .trim() || undefined;
}

/**
 * Server-side Critic task: one entry per exact cited row id (in the given order),
 * with the bound market/side/label from the row map and the analysts' reasons.
 */
export function buildCriticRowTask(params: {
  citedRows: string[];
  rowMap: Map<string, RowOptionEntry>;
  citedLines?: Array<{ row: string; line: string }>;
  lineChecks?: Map<string, ShadowCriticLineCheck>;
  engineVetoByRow?: Map<string, EngineVetoLegResult>;
  analysts: Array<{ seat: string; scorecard: any }>;
}): ShadowCriticRowTaskEntry[] {
  const reasonsByRow = new Map<string, Array<{ seat: string; reason: string }>>();
  const addReason = (seat: string, row: string, reason: string) => {
    const list = reasonsByRow.get(row) || [];
    if (list.some((entry) => entry.seat === seat)) return;
    list.push({ seat, reason: reason.slice(0, 120) });
    reasonsByRow.set(row, list);
  };
  for (const analyst of params.analysts || []) {
    const card = analyst?.scorecard;
    if (!card || typeof card !== 'object') continue;
    const seat = String(analyst.seat || 'analyst');
    const cardKeyRisk = cleanReason(card.key_risk);
    const seenRows = new Set<string>();
    for (const pick of Array.isArray(card.picks) ? card.picks : []) {
      const row = normalizeRowId(pick);
      if (!row) continue;
      const reason =
        cleanReason(pick?.note) || cleanReason(pick?.reason) || cardKeyRisk || 'cited pick';
      addReason(seat, row, reason);
      seenRows.add(row);
    }
    for (const rawRow of Array.isArray(card.parlay?.rows) ? card.parlay.rows : []) {
      const row = normalizeRowId(rawRow);
      if (!row || seenRows.has(row)) continue;
      const reason = cardKeyRisk ? `parlay leg; key risk: ${cardKeyRisk}` : 'parlay leg';
      addReason(seat, row, reason);
      seenRows.add(row);
    }
  }
  const citedLineByRow = new Map(
    (params.citedLines || []).map((line) => [String(line.row || '').toUpperCase(), line.line])
  );
  return (params.citedRows || []).map((rawRow) => {
    const row = String(rawRow || '').trim().toUpperCase();
    const rowEntry = params.rowMap.get(row);
    const label = String(rowEntry?.text || citedLineByRow.get(row) || row).trim();
    const hydrated: any = { row };
    try {
      hydratePickFromBoundRow(hydrated, params.rowMap);
    } catch {
      // Keep the raw label fallback when a row cannot be hydrated.
    }
    const market = String(hydrated.market || fallbackMarketFromLabel(label) || 'unknown').trim();
    const side = String(hydrated.side || fallbackSideFromLabel(label) || label).trim();
    const analystReasons = reasonsByRow.get(row) || [];
    const analystReason =
      analystReasons.length > 0
        ? analystReasons.map((entry) => `${entry.seat}: ${entry.reason}`).join('; ')
        : 'no analyst reason recorded';
    const lineCheck = params.lineChecks?.get(row);
    const engineVeto = params.engineVetoByRow?.get(row);
    const lineMovement = rowEntry?.lineMovement;
    const includeLineMovement =
      lineMovement !== undefined &&
      (lineMovement.steam || lineMovement.opening.status !== 'opening_missing');
    return {
      row,
      market,
      side,
      label,
      analystReason,
      analystReasons,
      ...(lineCheck ? { lineCheck } : {}),
      ...(includeLineMovement ? { lineMovement } : {}),
      ...(engineVeto ? { engineVeto } : {}),
    };
  });
}

export type CriticVetoReasonCategory =
  | 'stale_line'
  | 'steam_against_leg'
  | 'line_movement'
  | 'heavy_chalk'
  | 'bare_exception'
  | 'injury_health'
  | 'other';

const CRITIC_REASON_CATEGORY_ORDER: CriticVetoReasonCategory[] = [
  'stale_line',
  'steam_against_leg',
  'line_movement',
  'heavy_chalk',
  'bare_exception',
  'injury_health',
  'other',
];

/** Classifies a Critic veto/risk note into a compact reason bucket for reporting. */
export function classifyCriticVerdictReason(note: string): CriticVetoReasonCategory {
  const text = cleanReason(note).toLowerCase();
  if (/\bstale[_-]?line|\bstale\b|another\s+day|wrong\s+day|old\s+line|snapshot\s+(?:line|source|mismatch|missing|after)/i.test(text)) {
    return 'stale_line';
  }
  if (/\bsteam[_-]?against[_-]?leg\b/i.test(text)) return 'steam_against_leg';
  if (/\bbare[- ]?exception\b|\bexception\b/i.test(text)) return 'bare_exception';
  if (/\bline\s*(?:move(?:ment)?|moved|moving|shift)|\bmarket\s*(?:move(?:ment)?|moved)|\bmovement\s+against|\bcontra[- ]?steam|\bsteam\b|\brlm\b|reverse\s+line/i.test(text)) {
    return 'line_movement';
  }
  if (/\bheavy\s+chalk|\bchalk\b|too\s+(?:much|heavy)\s+chalk|juiced|expensive|bad\s+price|price\s+risk/i.test(text)) {
    return 'heavy_chalk';
  }
  if (/\binjur|\bhealth\b|questionable|\bout\b|roster|availability/i.test(text)) {
    return 'injury_health';
  }
  return 'other';
}

export function summarizeCriticVerdictCard(card: any): {
  counts: ShadowCriticVerdictCounts;
  reasonCounts: Record<string, number>;
} {
  const counts: ShadowCriticVerdictCounts = { approve: 0, veto: 0, risk: 0 };
  const reasonCounts: Record<string, number> = {};
  const verdicts = Array.isArray(card?.verdicts) ? card.verdicts : [];
  for (const entry of verdicts) {
    const verdict = String(entry?.verdict || '').toLowerCase();
    if (verdict === 'approve' || verdict === 'veto' || verdict === 'risk') {
      counts[verdict] += 1;
      if (verdict !== 'approve') {
        const category = classifyCriticVerdictReason(String(entry?.note || ''));
        reasonCounts[category] = (reasonCounts[category] || 0) + 1;
      }
    }
  }
  const ordered: Record<string, number> = {};
  for (const category of CRITIC_REASON_CATEGORY_ORDER) {
    if (reasonCounts[category]) ordered[category] = reasonCounts[category]!;
  }
  return { counts, reasonCounts: ordered };
}

/** True when the note cites line movement and no other concrete row defect. */
export function isLineMovementOnlyCriticNote(note: string): boolean {
  const text = cleanReason(note).toLowerCase();
  if (!text) return false;
  const hasMovementTopic =
    /\b(?:line|market|steam|movement|rlm|contra[- ]?steam)\b/.test(text) &&
    /\b(?:move(?:ment)?|moved|moving|shift|against|adverse|steam|rlm|contrarian|late)\b/.test(text);
  if (!hasMovementTopic) return false;
  const hasOtherDefect =
    /\b(?:injur|health|questionable|roster|form|margin|weather|venue|variance|unsupported|missing\s+evidence|bare|exception|chalk|price|odds|value|consensus|divergence|guard|model_signal|public|trap|volatil\w*|defen[cs]e|pace|rebound|assist|turnover|rest|schedule|fatigue|motivation|coach|lineup|starter|stale|snapshot|another\s+day)\b/i.test(text);
  return !hasOtherDefect;
}

const STALE_LINE_NOTE: Record<string, string> = {
  stale_line_date: 'stale_line_date: snapshot source line is stale/from another day, not movement',
  stale_line_mismatch: 'stale_line_mismatch: row line not in snapshot source; stale line, not movement',
  stale_line_missing: 'stale_line_missing: no snapshot source; stale line, do not cite movement',
  stale_line_age_unavailable:
    'stale_line_age_unavailable: line age unavailable (missing or unparseable timestamp); stale line, not movement',
};

/**
 * Deterministic line guard on Critic verdicts:
 * - a movement-only veto/risk on a row whose line matches its fresh snapshot source
 *   is cleared to approve (the cited defect is false);
 * - a movement-only note on a stale/missing/mismatched source is relabeled with the
 *   named stale-line reason instead of a movement claim.
 * Notes that also cite another concrete defect are left unchanged.
 */
export function reviseCriticLineMovementVerdicts(params: {
  verdictCard: any;
  taskEntries: ShadowCriticRowTaskEntry[];
}): {
  scorecard: any;
  changed: boolean;
  adjustments: ShadowCriticLineGuardAdjustment[];
} {
  const card = params.verdictCard;
  if (!card || typeof card !== 'object' || !Array.isArray(card.verdicts)) {
    return { scorecard: card, changed: false, adjustments: [] };
  }
  const checksByRow = new Map<string, ShadowCriticLineCheck>();
  const engineVetoByRow = new Map<string, EngineVetoLegResult>();
  for (const entry of params.taskEntries || []) {
    const key = String(entry.row || '').toUpperCase();
    if (entry?.lineCheck) checksByRow.set(key, entry.lineCheck);
    if (entry?.engineVeto) engineVetoByRow.set(key, entry.engineVeto);
  }
  const adjustments: ShadowCriticLineGuardAdjustment[] = [];
  let changed = false;
  const verdicts = card.verdicts.map((entry: any) => {
    const row = String(entry?.row || '').toUpperCase();
    const verdict = String(entry?.verdict || '').toLowerCase() as ShadowCriticVerdict;
    const note = String(entry?.note || '');
    const engineVeto = engineVetoByRow.get(row);
    if (engineVeto?.failure) {
      const rawEngineNote = engineVeto.failure;
      const engineNote =
        rawEngineNote.length <= CRITIC_VERDICT_NOTE_MAX_CHARS
          ? rawEngineNote
          : `${rawEngineNote.slice(0, CRITIC_VERDICT_NOTE_MAX_CHARS - 3)}...`;
      if (verdict === 'approve' || verdict === 'risk') {
        changed = true;
        adjustments.push({
          row,
          from: verdict,
          to: 'veto',
          action: 'vetoed_engine_veto',
          basis: engineVeto.failure,
          note: engineNote,
        });
        return { ...entry, verdict: 'veto', note: engineNote };
      }
      if (verdict === 'veto' && !note.includes(engineVeto.failure)) {
        changed = true;
        adjustments.push({
          row,
          from: verdict,
          to: verdict,
          action: 'relabeled_engine_veto',
          basis: engineVeto.failure,
          note,
        });
        return { ...entry, note: engineNote };
      }
      return entry;
    }
    const check = checksByRow.get(row);
    if (!check) return entry;
    if (check.status === 'steam_against_leg') {
      const rawSteamNote = check.reason || 'steam_against_leg: steam move is against the leg';
      const steamNote = rawSteamNote.length <= 120 ? rawSteamNote : `${rawSteamNote.slice(0, 116)}...`;
      if (verdict === 'approve' || verdict === 'risk') {
        changed = true;
        adjustments.push({
          row,
          from: verdict,
          to: 'veto',
          action: 'vetoed_steam_against_leg',
          basis: check.status,
          note: steamNote,
        });
        return { ...entry, verdict: 'veto', note: steamNote };
      }
      if (!/steam_against_leg/i.test(note)) {
        changed = true;
        adjustments.push({
          row,
          from: verdict,
          to: verdict,
          action: 'relabeled_steam_against_leg',
          basis: check.status,
          note,
        });
        return { ...entry, note: steamNote };
      }
      return entry;
    }
    const freshnessStale =
      check.status === 'stale_line_date' && /\(stale_(?:age|date|market)\)/.test(String(check.reason || ''));
    const forcedVetoStatus =
      freshnessStale ||
      check.status === 'stale_line_age_unavailable' ||
      check.status === 'stale_line_mismatch' ||
      check.status === 'stale_line_missing';
    if (forcedVetoStatus && (verdict === 'approve' || verdict === 'risk')) {
      const staleNote = STALE_LINE_NOTE[check.status] || check.reason || note;
      changed = true;
      adjustments.push({
        row,
        from: verdict,
        to: 'veto',
        action: 'vetoed_stale_line',
        basis: check.status,
        note: check.reason || staleNote,
      });
      return { ...entry, verdict: 'veto', note: staleNote };
    }
    if ((verdict !== 'veto' && verdict !== 'risk') || !isLineMovementOnlyCriticNote(note)) {
      return entry;
    }
    if (check.status === 'matched' && (check.movement === 'none' || check.movement === 'for')) {
      const nextNote = 'line check matched snapshot source; movement-only veto cleared';
      changed = true;
      adjustments.push({
        row,
        from: verdict,
        to: 'approve',
        action: 'cleared_false_movement_veto',
        basis: `${check.status}/${check.movement}`,
        note,
      });
      return { ...entry, verdict: 'approve', note: nextNote };
    }
    if (check.status.startsWith('stale_line_')) {
      const nextNote = STALE_LINE_NOTE[check.status] || check.reason;
      changed = true;
      adjustments.push({
        row,
        from: verdict,
        to: verdict,
        action: 'relabeled_stale_line',
        basis: check.status,
        note,
      });
      return { ...entry, note: nextNote };
    }
    return entry;
  });
  if (!changed) return { scorecard: card, changed: false, adjustments: [] };
  const approved = verdicts.filter(
    (entry: any) => entry?.verdict === 'approve' || entry?.verdict === 'risk'
  ).length;
  const nextCard: any = {
    ...card,
    verdicts,
    ...(card.status === 'no_play' && approved > 0 ? { status: 'ok' } : {}),
  };
  return { scorecard: nextCard, changed: true, adjustments };
}

/**
 * Strict JSON schema sent to providers for the enumerated Critic verdict response.
 * All fields are required and additionalProperties is false so it is compatible
 * with provider strict structured-output modes (OpenRouter, Groq, Cloudflare).
 */
export function buildCriticVerdictResponseSchema(citedRows: string[]): Record<string, any> {
  const rows = citedRows
    .map((row) => String(row || '').trim().toUpperCase())
    .filter(Boolean);
  return {
    type: 'object',
    properties: {
      seat: { type: 'string' },
      verdicts: {
        type: 'array',
        minItems: rows.length,
        maxItems: rows.length,
        items: {
          type: 'object',
          properties: {
            row: rows.length > 0 ? { type: 'string', enum: rows } : { type: 'string' },
            verdict: { type: 'string', enum: ['approve', 'veto', 'risk'] },
            note: { type: 'string', minLength: 1, maxLength: CRITIC_VERDICT_NOTE_MAX_CHARS },
          },
          required: ['row', 'verdict', 'note'],
          additionalProperties: false,
        },
      },
    },
    required: ['seat', 'verdicts'],
    additionalProperties: false,
  };
}

export interface CriticResponseValidation {
  ok: boolean;
  scorecard?: ShadowCriticVerdictScorecard;
  error?: string;
  violations?: CriticContractViolation[];
  coercedFromLegacy?: boolean;
}

/**
 * Deterministic legacy coercion: maps a legacy free-pick `picks` reply onto the
 * exact enumerated cited rows when every referenced row id is cited. Non-picked
 * cited rows become `risk` (or `veto` when no legacy risk note exists). Any
 * uncited or malformed row id fails with the named LEGACY_ROW_MISMATCH violation.
 */
export function coerceLegacyCriticPicks(
  raw: unknown,
  seat: string = 'critic',
  citedRows: string[] = []
): CriticResponseValidation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, any>;
  if (Array.isArray(data.verdicts)) return null;
  if (!Array.isArray(data.picks)) return null;
  const expected = citedRows
    .map((row) => String(row || '').trim().toUpperCase())
    .filter(Boolean);
  const expectedSet = new Set(expected);
  const referenced = new Set<string>();
  const malformed: string[] = [];
  const addRow = (value: unknown, label: string) => {
    if (value === undefined || value === null) return;
    const row = normalizeRowId(value);
    if (row) {
      referenced.add(row);
      return;
    }
    malformed.push(`${label} has no valid row id`);
  };
  for (const pick of data.picks) addRow(pick, 'legacy picks entry');
  for (const risk of Array.isArray(data.row_risks) ? data.row_risks : []) {
    addRow(risk, 'legacy row_risks entry');
  }
  for (const row of Array.isArray(data.parlay?.rows) ? data.parlay.rows : []) {
    addRow(row, 'legacy parlay row');
  }
  for (const row of Array.isArray(data.parlay_legs) ? data.parlay_legs : []) {
    if (row && typeof row === 'object') addRow(row, 'legacy parlay_legs entry');
  }
  const uncited = sortRows(Array.from(referenced).filter((row) => !expectedSet.has(row)));
  if (expected.length === 0 || malformed.length > 0 || uncited.length > 0) {
    const details: string[] = [];
    if (uncited.length > 0) details.push(`referenced uncited row(s): ${uncited.join(', ')}`);
    if (malformed.length > 0) details.push(malformed.join('; '));
    if (expected.length === 0) details.push('no cited rows are enumerated');
    const message = `[LEGACY_ROW_MISMATCH] legacy critic picks do not match the enumerated cited rows (${details.join('; ')}); expected rows: ${expected.join(', ') || 'none'}`;
    return {
      ok: false,
      error: message,
      violations: [{
        code: 'LEGACY_ROW_MISMATCH',
        message,
        ...(uncited.length > 0 ? { rows: uncited } : { rows: expected }),
      }],
    };
  }
  const picksByRow = new Map<string, any>();
  for (const pick of data.picks) {
    const row = normalizeRowId(pick);
    if (row && !picksByRow.has(row)) picksByRow.set(row, pick);
  }
  const risksByRow = new Map<string, any>();
  for (const risk of Array.isArray(data.row_risks) ? data.row_risks : []) {
    const row = normalizeRowId(risk);
    if (row && !risksByRow.has(row)) risksByRow.set(row, risk);
  }
  const globalKeyRisk = cleanReason(data.key_risk, CRITIC_VERDICT_NOTE_MAX_CHARS);
  const verdicts = expected.map((row) => {
    const pick = picksByRow.get(row);
    const risk = risksByRow.get(row);
    const riskNote =
      cleanReason(risk?.key_risk, CRITIC_VERDICT_NOTE_MAX_CHARS) ||
      cleanReason(risk?.note, CRITIC_VERDICT_NOTE_MAX_CHARS) ||
      cleanReason(risk?.reason, CRITIC_VERDICT_NOTE_MAX_CHARS);
    if (pick) {
      const note =
        cleanReason(pick?.note, CRITIC_VERDICT_NOTE_MAX_CHARS) ||
        cleanReason(pick?.reason, CRITIC_VERDICT_NOTE_MAX_CHARS) ||
        riskNote || globalKeyRisk || 'legacy pick';
      return { row, verdict: 'approve' as const, note };
    }
    if (risk || globalKeyRisk) {
      return {
        row,
        verdict: 'risk' as const,
        note: riskNote || globalKeyRisk || 'legacy non-pick risk',
      };
    }
    return { row, verdict: 'veto' as const, note: 'legacy critic did not pick this row' };
  });
  const candidate: Record<string, any> = { seat, verdicts };
  if (globalKeyRisk) candidate.key_risk = globalKeyRisk;
  if (typeof data.confidence === 'number' && Number.isFinite(data.confidence)) {
    candidate.confidence = Math.min(1, Math.max(0, data.confidence));
  }
  if (data.status === 'ok' || data.status === 'no_play') candidate.status = data.status;
  const parsed = CriticVerdictScorecardSchema.safeParse(candidate);
  if (!parsed.success) {
    const error = (parsed.error.issues || [])
      .map((issue: any) => `${(issue.path || []).join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
      .slice(0, 400);
    const message = error || 'coerced legacy critic response failed verdict schema';
    return {
      ok: false,
      error: message,
      violations: [{ code: 'SCHEMA_VALIDATION_FAILED', message }],
    };
  }
  return { ok: true, scorecard: parsed.data, coercedFromLegacy: true };
}

/** Strict critic response validation with deterministic legacy `picks` coercion. */
export function validateCriticVerdictResponse(
  raw: unknown,
  seat: string = 'critic',
  citedRows: string[] = []
): CriticResponseValidation {
  const strict = parseStrictJsonObject(raw);
  if (!strict.ok) {
    return { ok: false, error: strict.error || 'critic reply is not a strict JSON object' };
  }
  const candidate = { ...(strict.data || {}), seat };
  const parsed = CriticVerdictScorecardSchema.safeParse(candidate);
  if (parsed.success) {
    return { ok: true, scorecard: parsed.data };
  }
  const coerced = coerceLegacyCriticPicks(strict.data, seat, citedRows);
  if (coerced) return coerced;
  const error = (parsed.error.issues || [])
    .map((issue: any) => `${(issue.path || []).join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
    .slice(0, 400);
  return { ok: false, error: error || 'invalid critic verdict scorecard' };
}

/** Adds the exact ordered cited rows and verdict shape to a Critic repair prompt. */
export function buildCriticVerdictRepairPrompt(
  basePrompt: string,
  error: string | undefined,
  citedRows: string[]
): string {
  const expected = citedRows
    .map((row) => String(row || '').trim().toUpperCase())
    .filter(Boolean);
  const list = expected.length > 0 ? expected.join(', ') : 'none';
  return [
    basePrompt,
    '',
    `[SYSTEM: Your previous reply was not a valid critic verdict scorecard (${error || 'validation failed'}). Reply again with the corrected JSON object only.]`,
    '',
    'CRITIC VERDICT REPAIR:',
    `Expected rows in exact order (${expected.length} entries): ${list}`,
    'Return exactly one verdict per expected row, in the same order.',
    'Each entry MUST be {"row":"R1","verdict":"approve|veto|risk","note":"short note"}.',
    'Do NOT add rows, omit rows, duplicate rows, reorder rows, or emit picks/row_risks.',
  ].join('\n');
}

/** Hard Critic verdict contract: exactly one verdict per cited row, in the same order. */
export function validateCriticVerdicts(params: {
  scorecard: any;
  citedRows: string[];
}): CriticContractResult {
  const expected: string[] = params.citedRows
    .map((row) => String(row || '').trim().toUpperCase())
    .filter(Boolean);
  const expectedText = expected.length > 0 ? expected.join(', ') : 'none';
  const expectedSet = new Set<string>(expected);
  const verdicts: any[] = Array.isArray(params.scorecard?.verdicts) ? params.scorecard.verdicts : [];
  const actualRows: string[] = verdicts.map((entry: any) => normalizeRowId(entry?.row) || '');
  const actualSet = new Set<string>(actualRows.filter(Boolean));
  const errors: string[] = [];
  const violations: CriticContractViolation[] = [];

  const missing: string[] = expected.filter((row) => !actualSet.has(row));
  if (missing.length > 0) {
    const message = `critic verdicts missing cited row(s): ${missing.join(', ')}; expected exactly ${expected.length} verdict(s) in order: ${expectedText}`;
    errors.push(message);
    violations.push({ code: 'MISSING_ROW_VERDICT', message, rows: missing });
  }
  const extra: string[] = Array.from(
    new Set<string>(actualRows.filter((row) => row && !expectedSet.has(row)))
  );
  if (extra.length > 0) {
    const message = `critic verdict added uncited row(s): ${extra.join(', ')}; expected exactly ${expected.length} verdict(s) in order: ${expectedText}`;
    errors.push(message);
    violations.push({ code: 'UNCITED_ROW', message, rows: sortRows(extra) });
  }
  const duplicates: string[] = Array.from(
    new Set<string>(actualRows.filter((row, index) => row && actualRows.indexOf(row) !== index))
  );
  if (duplicates.length > 0) {
    const message = `critic verdicts duplicate row(s): ${sortRows(duplicates).join(', ')}; expected exactly one verdict per row in order: ${expectedText}`;
    errors.push(message);
    violations.push({ code: 'DUPLICATE_ROW_VERDICT', message, rows: sortRows(duplicates) });
  }
  if (
    missing.length === 0 &&
    extra.length === 0 &&
    duplicates.length === 0 &&
    actualRows.join(',') !== expected.join(',')
  ) {
    const message = `critic verdicts must use the exact cited row order: ${expectedText}; got ${actualRows.join(', ') || 'none'}`;
    errors.push(message);
    violations.push({ code: 'VERDICT_ROW_ORDER_MISMATCH', message, rows: expected });
  }
  return { ok: errors.length === 0, errors, violations };
}

/** Converts the Critic's verdict scorecard into the internal allowlist/veto shape. */
export function criticVerdictCardToScorecard(verdictCard: any): any {
  const verdicts = Array.isArray(verdictCard?.verdicts) ? verdictCard.verdicts : [];
  const approved = verdicts.filter(
    (entry: any) => entry?.verdict === 'approve' || entry?.verdict === 'risk'
  );
  const picks = approved.map((entry: any) => ({
    row: String(entry.row || '').toUpperCase(),
    note: String(entry.note || '').slice(0, CRITIC_VERDICT_NOTE_MAX_CHARS),
  }));
  const row_risks = verdicts.map((entry: any) => ({
    row: String(entry.row || '').toUpperCase(),
    key_risk: String(entry.note || '').slice(0, CRITIC_VERDICT_NOTE_MAX_CHARS),
  }));
  const explicitKeyRisk = cleanReason(verdictCard?.key_risk, CRITIC_VERDICT_NOTE_MAX_CHARS);
  const riskNote =
    verdicts.find((entry: any) => entry?.verdict === 'veto')?.note ||
    verdicts.find((entry: any) => entry?.verdict === 'risk')?.note ||
    approved[0]?.note ||
    'No critic veto or risk note';
  const status =
    verdictCard?.status === 'no_play' || approved.length === 0 ? 'no_play' : 'ok';
  return {
    seat: 'critic',
    picks,
    edge: 0,
    key_risk: explicitKeyRisk || String(riskNote).slice(0, CRITIC_VERDICT_NOTE_MAX_CHARS),
    confidence:
      typeof verdictCard?.confidence === 'number' && Number.isFinite(verdictCard.confidence)
        ? Math.min(1, Math.max(0, verdictCard.confidence))
        : 0.5,
    status,
    row_risks,
  };
}

function normalizeManagerProbability(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > 1) return null;
    return Math.round(value * 10000) / 10000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const isPercent = trimmed.endsWith('%');
    const numeric = Number(isPercent ? trimmed.slice(0, -1).trim() : trimmed);
    if (!Number.isFinite(numeric)) return null;
    const probability = isPercent ? numeric / 100 : numeric;
    if (probability < 0 || probability > 1) return null;
    return Math.round(probability * 10000) / 10000;
  }
  return null;
}

type ManagerProbabilityLookup =
  | { kind: 'valid'; container: Record<string, any>; key: string; value: number }
  | { kind: 'invalid'; container: Record<string, any>; key: string }
  | { kind: 'missing' };

function findManagerProbability(result: any): ManagerProbabilityLookup {
  const meta = result?.metadata && typeof result.metadata === 'object' ? result.metadata : null;
  const candidates: Array<[unknown, Record<string, any> | null, string]> = [
    [result?.winProbability, result, 'winProbability'],
    [result?.win_probability, result, 'win_probability'],
    [result?.parlayWinProbability, result, 'parlayWinProbability'],
    [result?.parlay_win_probability, result, 'parlay_win_probability'],
    [result?.probability, result, 'probability'],
    [meta?.winProbability, meta, 'winProbability'],
    [meta?.win_probability, meta, 'win_probability'],
    [meta?.parlayWinProbability, meta, 'parlayWinProbability'],
    [meta?.parlay_win_probability, meta, 'parlay_win_probability'],
    [meta?.probability, meta, 'probability'],
  ];
  let invalid: { container: Record<string, any>; key: string } | null = null;
  for (const [raw, container, key] of candidates) {
    if (!container || raw === undefined || raw === null || raw === '') continue;
    const value = normalizeManagerProbability(raw);
    if (value !== null) return { kind: 'valid', container, key, value };
    if (!invalid) invalid = { container, key };
  }
  return invalid ? { kind: 'invalid', ...invalid } : { kind: 'missing' };
}

const appCalibratedMarkers = new WeakSet<object>();

function calibrateManagerProbability(
  result: any,
  fit: CalibrationFit | null | undefined,
  sportKey?: string
): ProbabilityCalibrationResult | null {
  if (!result || typeof result !== 'object') return null;
  const meta = result.metadata && typeof result.metadata === 'object' ? result.metadata : null;
  const existingRaw = meta?.probabilityCalibration ?? result.probabilityCalibration;
  if (existingRaw && typeof existingRaw === 'object' && appCalibratedMarkers.has(existingRaw)) {
    const existing = readProbabilityCalibrationMarker(existingRaw);
    if (existing) return existing;
  }
  const candidate = findManagerProbability(result);
  let calibrated: ProbabilityCalibrationResult;
  if (candidate.kind === 'valid') {
    calibrated = applyProbabilityCalibration(candidate.value, fit, sportKey);
    candidate.container[candidate.key] = calibrated.calibratedProbability;
  } else if (candidate.kind === 'invalid') {
    calibrated = unavailableProbabilityCalibration(null, fit?.sampleSize ?? 0, 'win_probability_out_of_range');
    candidate.container[candidate.key] = null;
  } else {
    calibrated = unavailableProbabilityCalibration(null, fit?.sampleSize ?? 0, 'missing_win_probability');
  }
  if (!result.metadata || typeof result.metadata !== 'object') result.metadata = {};
  result.metadata.probabilityCalibration = calibrated;
  appCalibratedMarkers.add(calibrated);
  return calibrated;
}

function collectManagerText(result: any): string {
  if (!result || typeof result !== 'object') return '';
  const texts: string[] = [];
  for (const key of ['summary', 'analysis', 'ui_title', 'reason', 'key_risk']) {
    if (typeof result[key] === 'string' && result[key].trim()) texts.push(result[key]);
  }
  for (const scorecard of Array.isArray(result.scorecards) ? result.scorecards : []) {
    if (!scorecard || typeof scorecard !== 'object') continue;
    for (const key of ['notes', 'verdict', 'summary', 'reason']) {
      if (typeof scorecard[key] === 'string' && scorecard[key].trim()) texts.push(scorecard[key]);
    }
  }
  for (const pick of Array.isArray(result.picks) ? result.picks : []) {
    if (typeof pick === 'string') {
      texts.push(pick);
    } else if (pick && typeof pick === 'object') {
      for (const key of ['reason', 'note', 'rationale']) {
        if (typeof pick[key] === 'string' && pick[key].trim()) texts.push(pick[key]);
      }
    }
  }
  return texts.join('\n');
}

/** Returns the matching phrase when the Manager claims analyst consensus/agreement. */
export function findManagerConsensusClaim(result: any): string | null {
  const combined = collectManagerText(result);
  if (!combined) return null;
  const pattern =
    /\b(?:analyst|analysts|analyst[- ]level|cross[- ]analyst|a1\s*(?:and|\/|&)\s*a2|both\s+(?:proposers|analysts))\b[^.\n]{0,60}\b(?:consensus|agree(?:s|d|ment)?|unanimous|concur(?:s|red)?|aligned)\b|\b(?:consensus|unanimous)\b[^.\n]{0,60}\b(?:analyst|analysts|a1|a2|both seats|proposers?)\b|\banalyst consensus\b/gi;
  const negation = /\b(?:no|not|never|cannot|without|zero|absent|lacks?|lack(?:ing)?|missing|none|neither|nor)\b/i;
  for (const match of combined.matchAll(pattern)) {
    const index = match.index ?? 0;
    const before = combined.slice(Math.max(0, index - 40), index).split(/[.;\n]/).pop() || '';
    const after = (combined.slice(index + match[0].length, index + match[0].length + 40).split(/[.;\n]/)[0]) || '';
    if (negation.test(`${before} ${after}`)) continue;
    return match[0].replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  return null;
}

function shortPickLabel(pick: unknown): string {
  if (typeof pick === 'string') return pick.slice(0, 80);
  try {
    return JSON.stringify(pick ?? null).slice(0, 120);
  } catch {
    return String(pick ?? '');
  }
}

function parseOddsFromOptionText(text: string | undefined): number | null {
  if (!text) return null;
  const matches = Array.from(text.matchAll(/\(([+-]?\d{2,4})\)/g));
  if (matches.length === 0) return null;
  const value = Number(matches[matches.length - 1]![1]);
  return Number.isFinite(value) && Math.abs(value) >= 100 ? value : null;
}

function americanToDecimalOdds(american: number): number {
  const decimal = american > 0 ? 1 + american / 100 : 1 + 100 / Math.abs(american);
  return Math.round(decimal * 10000) / 10000;
}

function extractManagerPickReason(pick: any): string {
  if (!pick || typeof pick !== 'object') return '';
  const values: unknown[] = [pick.reason, pick.pickReason, pick.rationale, pick.note];
  if (Array.isArray(pick.reasons)) values.push(...pick.reasons);
  const parts: string[] = [];
  for (const value of values) {
    if (Array.isArray(value)) {
      parts.push(...value.map((entry) => String(entry ?? '').trim()).filter(Boolean));
    } else if (typeof value === 'string' && value.trim()) {
      parts.push(value.trim());
    }
  }
  return parts.join(' | ');
}

function enrichFinalManagerPick(
  pick: any,
  rowId: string,
  rowMap: Map<string, RowOptionEntry>,
  approvedNotes?: Map<string, string>
): any {
  const out = pick && typeof pick === 'object' && !Array.isArray(pick) ? { ...pick } : { row: rowId };
  out.row = rowId;
  hydratePickFromBoundRow(out, rowMap);
  const entry = rowMap.get(rowId);
  const oddsAmerican = parseOddsFromOptionText(entry?.text);
  if (oddsAmerican !== null) {
    out.odds = oddsAmerican;
    out.oddsAmerican = oddsAmerican;
    out.oddsDecimal = americanToDecimalOdds(oddsAmerican);
  }
  const reason = extractManagerPickReason(out) || approvedNotes?.get(rowId) || `Critic-approved row ${rowId}`;
  out.reason = reason;
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rejectedRowPattern(rowIds: string[]): RegExp | null {
  if (rowIds.length === 0) return null;
  return new RegExp(`\\b(?:${rowIds.map(escapeRegExp).join('|')})\\b`, 'i');
}

function containsRejectedRow(value: unknown, pattern: RegExp | null): boolean {
  if (!pattern) return false;
  if (typeof value === 'string') return pattern.test(value);
  if (Array.isArray(value)) return value.some((entry) => containsRejectedRow(entry, pattern));
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((entry) => containsRejectedRow(entry, pattern));
  }
  return false;
}

/** Drops sentences/clauses that mention rejected row ids and scrubs any remaining tokens. */
function sanitizeRejectedRowText(text: string, rowIds: string[], pattern: RegExp | null): string {
  if (!pattern || !pattern.test(text)) return text;
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part && !pattern.test(part));
  if (sentences.length > 0) return sentences.join(' ').replace(/\s+/g, ' ').trim();
  let scrubbed = text;
  for (const rowId of rowIds) {
    scrubbed = scrubbed.replace(new RegExp(`\\b${escapeRegExp(rowId)}\\b`, 'gi'), ' ');
  }
  return scrubbed
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/^[,.;:\s-]+|[,.;:\s-]+$/g, '')
    .trim();
}

function sanitizeDeepValues<T>(value: T, rowIds: string[], pattern: RegExp | null): T {
  if (!pattern) return value;
  if (typeof value === 'string') {
    return sanitizeRejectedRowText(value, rowIds, pattern) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeDeepValues(entry, rowIds, pattern)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeDeepValues(entry, rowIds, pattern);
    }
    return out as T;
  }
  return value;
}

const MANAGER_METADATA_RESERVED_KEYS = new Set([
  'shadowContract',
  'probabilityCalibration',
  'winProbability',
  'win_probability',
  'parlayWinProbability',
  'parlay_win_probability',
  'probability',
]);

function sanitizeManagerComponents(
  components: unknown,
  rowIds: string[],
  pattern: RegExp | null
): any[] {
  if (!Array.isArray(components)) return [];
  const out: any[] = [];
  for (const component of components) {
    if (!component || typeof component !== 'object' || Array.isArray(component)) {
      if (!containsRejectedRow(component, pattern)) out.push(component);
      continue;
    }
    const comp = component as Record<string, any>;
    if (comp.type === 'DataTable' && Array.isArray(comp.props?.rows)) {
      const originalRows = comp.props.rows;
      const rows = originalRows
        .filter((row: unknown) => !containsRejectedRow(row, pattern))
        .map((row: unknown) => sanitizeDeepValues(row, rowIds, pattern));
      if (originalRows.length > 0 && rows.length === 0) continue;
      const props = sanitizeDeepValues({ ...comp.props, rows }, rowIds, pattern);
      out.push({ ...comp, props });
      continue;
    }
    if (comp.type === 'InsightList' && Array.isArray(comp.props?.insights)) {
      const originalInsights = comp.props.insights;
      const insights = originalInsights
        .filter((insight: unknown) => !containsRejectedRow(insight, pattern))
        .map((insight: unknown) => sanitizeDeepValues(insight, rowIds, pattern));
      if (originalInsights.length > 0 && insights.length === 0) continue;
      const props = sanitizeDeepValues({ ...comp.props, insights }, rowIds, pattern);
      out.push({ ...comp, props });
      continue;
    }
    if (containsRejectedRow(comp, pattern)) continue;
    out.push(comp);
  }
  return out;
}

function fallbackSummaryFromRemainingPicks(
  result: any,
  rowIds: string[],
  pattern: RegExp | null,
  rowMap: Map<string, RowOptionEntry>,
  approvedNotes?: Map<string, string>
): string {
  const picks = Array.isArray(result?.picks) ? result.picks : [];
  const parts: string[] = [];
  for (const pick of picks) {
    const rowId = normalizeRowId(pick);
    if (!rowId || (pattern && pattern.test(rowId))) continue;
    const entry = rowMap.get(rowId);
    const label = entry?.text ? `${rowId} ${entry.text}` : rowId;
    const rawReason = extractManagerPickReason(pick);
    const reason = rawReason
      ? sanitizeRejectedRowText(rawReason, rowIds, pattern)
      : (approvedNotes?.get(rowId) || 'Critic-approved leg');
    parts.push(`${label} — ${reason || 'Critic-approved leg'}`);
  }
  return parts.length > 0
    ? `Final Critic-approved legs: ${parts.join('; ')}.`
    : 'No selected legs remain after Manager contract enforcement.';
}

function sanitizePickReasonFields(
  pick: any,
  rowId: string,
  rowIds: string[],
  pattern: RegExp | null,
  approvedNotes?: Map<string, string>
): void {
  if (!pick || typeof pick !== 'object' || Array.isArray(pick) || !pattern) return;
  const fallback = approvedNotes?.get(rowId) || `Critic-approved row ${rowId}`;
  for (const key of ['reason', 'pickReason', 'rationale', 'note']) {
    if (typeof pick[key] === 'string' && pattern.test(pick[key])) {
      pick[key] = sanitizeRejectedRowText(pick[key], rowIds, pattern) || fallback;
    }
  }
  if (Array.isArray(pick.reasons)) {
    pick.reasons = pick.reasons
      .map((entry: unknown) =>
        typeof entry === 'string' ? sanitizeRejectedRowText(entry, rowIds, pattern) : entry
      )
      .filter((entry: unknown) => typeof entry !== 'string' || entry.trim().length > 0);
  }
}

/**
 * After the contract rejects picks, stored Manager text/components must name only the
 * remaining legs. Rejected ids live only in rejectedPickIds/rejectedPicks.
 */
function sanitizeManagerRecordAfterContract(
  result: any,
  rejectedPicks: ManagerRejectedPick[],
  rowMap: Map<string, RowOptionEntry>,
  approvedNotes?: Map<string, string>
): void {
  if (!result || typeof result !== 'object') return;
  const remainingRowIds = new Set(
    (Array.isArray(result.picks) ? result.picks : [])
      .map((pick: unknown) => normalizeRowId(pick) || '')
      .filter(Boolean)
  );
  const rowIds = Array.from(
    new Set(
      rejectedPicks
        .map((rejected) => String(rejected.row || '').trim().toUpperCase())
        .filter((rowId) => Boolean(rowId) && !remainingRowIds.has(rowId))
    )
  );
  const pattern = rejectedRowPattern(rowIds);
  if (!pattern) return;
  for (const pick of Array.isArray(result.picks) ? result.picks : []) {
    const rowId = normalizeRowId(pick) || '';
    sanitizePickReasonFields(pick, rowId, rowIds, pattern, approvedNotes);
  }
  if (Array.isArray(result.components)) {
    result.components = sanitizeManagerComponents(result.components, rowIds, pattern);
  }
  if (Array.isArray(result.scorecards)) {
    result.scorecards = sanitizeDeepValues(result.scorecards, rowIds, pattern);
  }
  if (result.metadata && typeof result.metadata === 'object' && !Array.isArray(result.metadata)) {
    const nextMetadata: Record<string, unknown> = { ...result.metadata };
    for (const key of Object.keys(nextMetadata)) {
      if (MANAGER_METADATA_RESERVED_KEYS.has(key)) continue;
      nextMetadata[key] = sanitizeDeepValues(nextMetadata[key], rowIds, pattern);
    }
    result.metadata = nextMetadata;
  }
  const fallbackSummary = fallbackSummaryFromRemainingPicks(result, rowIds, pattern, rowMap, approvedNotes);
  if (typeof result.ui_title === 'string' && pattern.test(result.ui_title)) {
    result.ui_title = sanitizeRejectedRowText(result.ui_title, rowIds, pattern) || 'Selected legs';
  }
  if (typeof result.summary === 'string' && pattern.test(result.summary)) {
    result.summary = fallbackSummary;
  }
  for (const key of ['analysis', 'reasoning', 'key_risk']) {
    if (typeof result[key] === 'string' && pattern.test(result[key])) {
      const cleaned = sanitizeRejectedRowText(result[key], rowIds, pattern);
      result[key] = key === 'key_risk' ? cleaned : (cleaned || fallbackSummary);
    }
  }
  if (
    typeof result.reason === 'string' &&
    pattern.test(result.reason) &&
    !/^(?:manager_unapproved_pick|insufficient_approved_legs|No Critic-approved rows are available)\b/i.test(result.reason)
  ) {
    result.reason = sanitizeRejectedRowText(result.reason, rowIds, pattern) || fallbackSummary;
  }
}

function unapprovedPickNoPlayReason(
  rejectedPicks: ManagerRejectedPick[],
  targetLegCount: number,
  remainingCount: number
): string {
  const rows = rejectedPicks
    .filter((rejected) => /^not in critic-approved rows\b/i.test(rejected.reason))
    .map((rejected) => rejected.row)
    .filter((row): row is string => Boolean(row));
  const named = rows.join(', ') || '(invalid)';
  return `manager_unapproved_pick: Manager named row(s) outside the Critic-approved list (${named}); ${remainingCount} of ${targetLegCount} required legs remain`;
}

/**
 * Ports scorecardManager.ts approval/veto filtering into the shadow runner:
 * the Manager may only keep rows the Critic approved (from either proposer, even
 * when overlap is 0 or low), every kept pick must bind to its row label, and a
 * false consensus claim with 0 analyst row overlap is flagged in metadata only
 * (never as an errors[] entry). When targetLegs is set, the final response is
 * one ordered ticket of exactly that many approved legs (with odds + reason), or
 * a named insufficient_approved_legs no-play reason when rows cannot support it.
 * Mutates result in place and returns contract checks.
 */
export function enforceManagerContract(params: {
  result: any;
  rowMap: Map<string, RowOptionEntry>;
  approvedRowIds: string[];
  criticBlanketVeto: boolean;
  overlapCount: number;
  targetLegs?: number;
  approvedNotes?: Map<string, string>;
  /** When true, fewer manager-returned legs than target can reduce the target instead of no-play. */
  adaptiveLegCount?: boolean;
  /** App-level calibration fit from restored observations; null/omitted = calibration_unavailable. */
  calibrationFit?: CalibrationFit | null;
  calibrationSportKey?: string;
}): ManagerContractResult {
  const { result, rowMap, criticBlanketVeto, overlapCount } = params;
  const approvedRowIds = sortRows(params.approvedRowIds.map((row) => row.toUpperCase()));
  const approvedSet = new Set(approvedRowIds);
  let targetLegCount =
    typeof params.targetLegs === 'number' && Number.isFinite(params.targetLegs) && params.targetLegs > 0
      ? Math.floor(params.targetLegs)
      : null;
  const errors: string[] = [];
  const rejectedPicks: ManagerRejectedPick[] = [];
  const originalPicks = Array.isArray(result?.picks) ? result.picks : [];
  let unapprovedPickRejected = false;
  let consensusClaim: string | null = null;
  let consensusClaimRejected = false;
  let legCountReason: ManagerContractResult['legCountReason'] = null;
  let probabilityCalibration: ProbabilityCalibrationResult | null = null;

  if (result && typeof result === 'object') {
    if (criticBlanketVeto) {
      if (originalPicks.length > 0) {
        rejectedPicks.push({
          row: null,
          reason: 'critic issued a blanket veto; no rows are approved',
        });
        errors.push(
          `manager pick(s) rejected: Risk Critic issued a blanket NO PLAY veto; no rows are approved`
        );
      }
      result.picks = [];
      result.criticApproved = false;
      result.wageringPass = true;
      result.pass = true;
      result.status = 'no_play';
      result.reason = SHADOW_NO_APPROVED_ROWS_REASON;
    } else {
      const kept: any[] = [];
      for (const pick of originalPicks) {
        const rowId = normalizeRowId(pick);
        if (!rowId) {
          rejectedPicks.push({
            row: null,
            reason: `pick has no valid row id (${shortPickLabel(pick)})`,
          });
          continue;
        }
        if (!approvedSet.has(rowId)) {
          unapprovedPickRejected = true;
          rejectedPicks.push({
            row: rowId,
            reason: `not in critic-approved rows (${approvedRowIds.join(', ') || 'none'})`,
          });
          continue;
        }
        const binding = checkPickRowSideBinding(pick, rowMap);
        if (!binding.valid) {
          rejectedPicks.push({
            row: rowId,
            reason: binding.reason || 'pick label contradicts bound row market/side',
          });
          continue;
        }
        kept.push(pick);
      }
      if (originalPicks.length > 0) {
        result.picks = kept;
      }
      for (const rejected of rejectedPicks) {
        errors.push(
          `manager pick ${rejected.row ?? '(invalid)'} rejected: ${rejected.reason}`
        );
      }
      if (approvedRowIds.length === 0) {
        result.picks = [];
        result.criticApproved = false;
        result.wageringPass = true;
        result.pass = true;
        result.status = 'no_play';
        result.reason = SHADOW_NO_APPROVED_ROWS_REASON;
      } else if (originalPicks.length > 0 && kept.length === 0) {
        result.criticApproved = false;
        result.wageringPass = true;
        result.pass = true;
        result.status = 'no_play';
        result.reason = unapprovedPickRejected
          ? unapprovedPickNoPlayReason(rejectedPicks, targetLegCount ?? 1, 0)
          : (result.reason || 'No manager picks survived critic approval and row-binding checks.');
      }
      if (targetLegCount !== null && approvedRowIds.length > 0) {
        if (approvedRowIds.length < targetLegCount) {
          legCountReason = SHADOW_INSUFFICIENT_APPROVED_LEGS;
          result.picks = [];
          result.criticApproved = false;
          result.wageringPass = true;
          result.pass = true;
          result.status = 'no_play';
          result.reason = `${SHADOW_INSUFFICIENT_APPROVED_LEGS}: ${approvedRowIds.length} approved row(s) available; ${targetLegCount} legs required`;
        } else {
          const deduped: any[] = [];
          const seenRows = new Set<string>();
          for (const pick of Array.isArray(result.picks) ? result.picks : []) {
            const rowId = normalizeRowId(pick);
            if (!rowId || seenRows.has(rowId)) continue;
            seenRows.add(rowId);
            deduped.push(pick);
          }
          const selected = deduped.slice(0, targetLegCount).map((pick) => {
            const rowId = normalizeRowId(pick) || '';
            return enrichFinalManagerPick(pick, rowId, rowMap, params.approvedNotes);
          });
          result.picks = selected;
          if (selected.length === targetLegCount) {
            result.wageringPass = false;
            result.pass = false;
            if (result.status === 'no_play') result.status = 'ok';
          } else if (selected.length < targetLegCount && unapprovedPickRejected) {
            legCountReason = 'manager_unapproved_pick';
            result.criticApproved = false;
            result.wageringPass = true;
            result.pass = true;
            result.status = 'no_play';
            result.reason = unapprovedPickNoPlayReason(rejectedPicks, targetLegCount, selected.length);
          } else if (
            selected.length > 0 &&
            selected.length < targetLegCount &&
            params.adaptiveLegCount === true
          ) {
            targetLegCount = selected.length;
            legCountReason = SHADOW_ADAPTIVE_LEG_COUNT_REASON;
            result.wageringPass = false;
            result.pass = false;
            if (result.status === 'no_play') result.status = 'ok';
          }
        }
      }
      sanitizeManagerRecordAfterContract(result, rejectedPicks, rowMap, params.approvedNotes);
    }

    if (overlapCount === 0) {
      consensusClaim = findManagerConsensusClaim(result);
      if (consensusClaim) {
        // Zero overlap is a normal outcome. Flag a false consensus claim in
        // metadata, but never as an errors[] entry and never by blocking picks.
        consensusClaimRejected = true;
      }
    }

    probabilityCalibration = calibrateManagerProbability(
      result,
      params.calibrationFit,
      params.calibrationSportKey
    );

    const shadowContract: Record<string, unknown> = {
      overlapRows: overlapCount,
      approvedRowCount: approvedRowIds.length,
      selectedLegCount: Array.isArray(result.picks) ? result.picks.length : 0,
    };
    if (targetLegCount !== null) shadowContract.targetLegCount = targetLegCount;
    if (legCountReason) shadowContract.legCountReason = legCountReason;
    if (rejectedPicks.length > 0) {
      result.rejectedPickIds = rejectedPicks;
      shadowContract.rejectedPicks = rejectedPicks;
      shadowContract.rejectedPickIds = rejectedPicks;
    }
    if (consensusClaimRejected) {
      shadowContract.consensusClaimRejected = true;
      shadowContract.consensusClaim = consensusClaim;
    }
    if (criticBlanketVeto) shadowContract.criticBlanketVeto = true;
    result.metadata = {
      ...(result.metadata && typeof result.metadata === 'object' ? result.metadata : {}),
      shadowContract,
      ...(probabilityCalibration ? { probabilityCalibration } : {}),
    };
  }

  const selectedRowIds = (Array.isArray(result?.picks) ? result.picks : [])
    .map((pick: unknown) => normalizeRowId(pick))
    .filter((row: string | undefined): row is string => Boolean(row));
  return {
    approvedRowIds,
    criticBlanketVeto,
    overlapCount,
    approvedRowCount: approvedRowIds.length,
    selectedLegCount: selectedRowIds.length,
    selectedRowIds,
    targetLegCount,
    legCountReason,
    rejectedPicks,
    rejectedPickIds: rejectedPicks,
    consensusClaimRejected,
    consensusClaim,
    probabilityCalibration,
    errors,
  };
}
