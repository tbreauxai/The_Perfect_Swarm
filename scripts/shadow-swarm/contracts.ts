import {
  checkPickRowSideBinding,
  type RowOptionEntry,
} from '../../src/swarm/tools/marketRowBinding.ts';

export interface AnalystOverlap {
  count: number;
  rows: string[];
  a1Rows: string[];
  a2Rows: string[];
}

export type CriticViolationCode =
  | 'INVALID_ROW_ID'
  | 'UNCITED_ROW'
  | 'LABEL_SIDE_MISMATCH'
  | 'MISSING_ROW_RISK';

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

export interface ManagerRejectedPick {
  row: string | null;
  reason: string;
}

export interface ManagerContractResult {
  approvedRowIds: string[];
  criticBlanketVeto: boolean;
  overlapCount: number;
  rejectedPicks: ManagerRejectedPick[];
  consensusClaimRejected: boolean;
  consensusClaim: string | null;
  errors: string[];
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

/** Adds the exact cited-row shortlist and hard constraints to a Critic repair prompt. */
export function appendCriticRepairGuidance(repairedPrompt: string, citedRows: string[]): string {
  const allowed = citedRows
    .map((row) => String(row || '').trim().toUpperCase())
    .filter(Boolean);
  const list = allowed.length > 0 ? allowed.join(', ') : 'none';
  return [
    repairedPrompt,
    '',
    'CRITIC CONTRACT REPAIR:',
    `Allowed row ids (exact, in order): ${list}`,
    `Picks MUST come from that list: ${list}. Do not pick any row outside it.`,
    'At most 8 picks.',
    'Every cited row needs a row_risk entry in row_risks (not only the picked rows).',
    'Each pick label must match its row market and side.',
  ].join('\n');
}

/** Hard Critic contract: cited-row subset, row_risks coverage, and row/side binding. */
export function validateCriticContract(params: {
  scorecard: any;
  citedRows: string[];
  rowMap: Map<string, RowOptionEntry>;
}): CriticContractResult {
  const { scorecard, rowMap } = params;
  const cited = sortRows(params.citedRows.map((row) => row.toUpperCase()));
  const citedSet = new Set(cited);
  const errors: string[] = [];
  const violations: CriticContractViolation[] = [];

  const picks = Array.isArray(scorecard?.picks) ? scorecard.picks : [];
  const uncited: string[] = [];
  for (const pick of picks) {
    const rowId = normalizeRowId(pick);
    if (!rowId) {
      const message = `critic pick has no valid row id: ${JSON.stringify(pick).slice(0, 120)}`;
      errors.push(message);
      violations.push({ code: 'INVALID_ROW_ID', message });
      continue;
    }
    if (!citedSet.has(rowId)) uncited.push(rowId);
    const binding = checkPickRowSideBinding(pick, rowMap);
    if (!binding.valid) {
      const message = `critic pick ${rowId} label contradicts bound row: ${binding.reason || 'row/side mismatch'}`;
      errors.push(message);
      violations.push({ code: 'LABEL_SIDE_MISMATCH', message, rows: [rowId] });
    }
  }
  if (uncited.length > 0) {
    const rows = sortRows(uncited);
    const message = `critic pick(s) ${rows.join(', ')} are not in the analysts' cited rows (${cited.join(', ') || 'none'})`;
    errors.push(message);
    violations.push({ code: 'UNCITED_ROW', message, rows });
  }

  const riskRows = new Set<string>();
  for (const risk of Array.isArray(scorecard?.row_risks) ? scorecard.row_risks : []) {
    const rowId = normalizeRowId(risk);
    if (rowId) riskRows.add(rowId);
  }
  const missingRisks = cited.filter((row) => !riskRows.has(row));
  if (missingRisks.length > 0) {
    const message = `critic row_risks missing cited row(s): ${missingRisks.join(', ')}`;
    errors.push(message);
    violations.push({ code: 'MISSING_ROW_RISK', message, rows: missingRisks });
  }

  return { ok: errors.length === 0, errors, violations };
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
    /\b(?:analyst|analysts|analyst[- ]level|cross[- ]analyst|a1\s*(?:and|\/|&)\s*a2|both\s+(?:proposers|analysts))\b[^.\n]{0,60}\b(?:consensus|agree(?:s|d|ment)?|unanimous|concur(?:s|red)?|aligned)\b|\b(?:consensus|unanimous)\b[^.\n]{0,60}\b(?:analyst|analysts|a1|a2|both seats|proposers?)\b|\banalyst consensus\b/i;
  const match = combined.match(pattern);
  return match ? match[0].replace(/\s+/g, ' ').trim().slice(0, 160) : null;
}

function shortPickLabel(pick: unknown): string {
  if (typeof pick === 'string') return pick.slice(0, 80);
  try {
    return JSON.stringify(pick ?? null).slice(0, 120);
  } catch {
    return String(pick ?? '');
  }
}

/**
 * Ports scorecardManager.ts approval/veto filtering into the shadow runner:
 * the Manager may only keep rows the Critic approved, every kept pick must bind
 * to its row label, and a consensus claim with 0 analyst row overlap is flagged.
 * Mutates result in place and returns the contract checks for report metadata.
 */
export function enforceManagerContract(params: {
  result: any;
  rowMap: Map<string, RowOptionEntry>;
  approvedRowIds: string[];
  criticBlanketVeto: boolean;
  overlapCount: number;
}): ManagerContractResult {
  const { result, rowMap, criticBlanketVeto, overlapCount } = params;
  const approvedRowIds = sortRows(params.approvedRowIds.map((row) => row.toUpperCase()));
  const approvedSet = new Set(approvedRowIds);
  const errors: string[] = [];
  const rejectedPicks: ManagerRejectedPick[] = [];
  const originalPicks = Array.isArray(result?.picks) ? result.picks : [];
  let consensusClaim: string | null = null;
  let consensusClaimRejected = false;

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
      if (originalPicks.length > 0 || result.wageringPass !== true) {
        result.wageringPass = true;
        result.pass = true;
        result.status = 'no_play';
        result.reason =
          result.reason || 'Risk Critic issued a blanket NO PLAY veto with no approved picks.';
      }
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
        result.criticApproved = false;
      }
      if (originalPicks.length > 0 && kept.length === 0) {
        result.criticApproved = false;
        result.wageringPass = true;
        result.pass = true;
        result.status = 'no_play';
        result.reason =
          result.reason || 'No manager picks survived critic approval and row-binding checks.';
      }
    }

    if (overlapCount === 0) {
      consensusClaim = findManagerConsensusClaim(result);
      if (consensusClaim) {
        consensusClaimRejected = true;
        errors.push(
          `manager consensus claim rejected: Overlap: 0 rows between a1 and a2 (claim: "${consensusClaim}")`
        );
      }
    }

    const shadowContract: Record<string, unknown> = { overlapRows: overlapCount };
    if (rejectedPicks.length > 0) shadowContract.rejectedPicks = rejectedPicks;
    if (consensusClaimRejected) {
      shadowContract.consensusClaimRejected = true;
      shadowContract.consensusClaim = consensusClaim;
    }
    if (criticBlanketVeto) shadowContract.criticBlanketVeto = true;
    result.metadata = {
      ...(result.metadata && typeof result.metadata === 'object' ? result.metadata : {}),
      shadowContract,
    };
  }

  return {
    approvedRowIds,
    criticBlanketVeto,
    overlapCount,
    rejectedPicks,
    consensusClaimRejected,
    consensusClaim,
    errors,
  };
}
