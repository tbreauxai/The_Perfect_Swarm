import type { GameHeader } from '../context/gameHeaders.ts';
import { pickMatchesVetoedTarget, type VetoedLegTarget } from '../tools/claimGrounding.ts';

export type LegRepairOutcome =
  | 'no_change'
  | 'drop_to_parlay'
  | 'downgrade_single'
  | 'kept_pre_repair'
  | 'all_failed';

export interface DeterministicLegRepairPlan {
  originalCount: number;
  survivingPicks: any[];
  droppedPicks: any[];
  /** Legs added from `swapCandidates` to reach the minimum leg count. */
  swappedPicks: any[];
  outcome: LegRepairOutcome;
  isParlay: boolean;
  downgradedToSingle: boolean;
  /** Legs still missing against `minLegs`; 0 when satisfied. */
  minLegsShortfall: number;
}

const eventIdOf = (pk: any): string => {
  const candidates = [pk?.event_id, pk?.eventId, pk?.game_id, pk?.gameId];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase();
  }
  return '';
};

const rowIdOf = (pk: any): string => {
  const raw = pk?.row ?? pk?.rowId ?? pk?.id;
  return typeof raw === 'string' && /^R\d+$/i.test(raw.trim()) ? raw.trim().toUpperCase() : '';
};

/**
 * Wave 3: deterministic repair with a minimum-legs rule.
 *
 * When a leg is dropped (for example a cold prop spot) and the ticket would fall
 * below `minLegs`, the repair may swap in an allowed `swapCandidates` leg instead of
 * shortening the ticket. If no swap can reach the minimum, the plan returns
 * `kept_pre_repair` with the original picks unchanged: the caller keeps the
 * pre-repair ticket and its negative-EV badge, never a shorter ticket.
 */
export function planDeterministicLegRepair(params: {
  picks: any[];
  rejectedTargets?: VetoedLegTarget[];
  allowedRows?: string[];
  headers?: GameHeader[];
  minLegs?: number;
  swapCandidates?: any[];
}): DeterministicLegRepairPlan {
  const picks = Array.isArray(params.picks) ? params.picks : [];
  const rejectedTargets = Array.isArray(params.rejectedTargets) ? params.rejectedTargets : [];
  const minLegs = Math.max(0, Math.floor(Number(params.minLegs) || 0));
  const allowedSet = Array.isArray(params.allowedRows) && params.allowedRows.length > 0
    ? new Set(params.allowedRows.map(r => String(r || '').trim().toUpperCase()).filter(Boolean))
    : null;

  const isRejected = (pk: any): boolean => rejectedTargets.some(t => pickMatchesVetoedTarget(pk, t));
  const isOutsideAllowed = (pk: any): boolean => {
    if (!allowedSet || !pk || typeof pk !== 'object') return false;
    const rowId = rowIdOf(pk);
    return Boolean(rowId && !allowedSet.has(rowId));
  };

  const survivingPicks: any[] = [];
  const droppedPicks: any[] = [];

  for (const pk of picks) {
    const matchesRejected = isRejected(pk);
    if (matchesRejected || isOutsideAllowed(pk)) {
      droppedPicks.push(pk);
    } else {
      survivingPicks.push(pk);
    }
  }

  if (droppedPicks.length === 0) {
    return {
      originalCount: picks.length,
      survivingPicks,
      droppedPicks,
      swappedPicks: [],
      outcome: 'no_change',
      isParlay: picks.length >= 2,
      downgradedToSingle: false,
      minLegsShortfall: 0,
    };
  }

  const swappedPicks: any[] = [];
  if (minLegs > 0 && survivingPicks.length < minLegs) {
    const usedEvents = new Set(survivingPicks.map(eventIdOf).filter(Boolean));
    const usedRows = new Set(survivingPicks.map(rowIdOf).filter(Boolean));
    const candidates = Array.isArray(params.swapCandidates) ? params.swapCandidates : [];
    for (const candidate of candidates) {
      if (survivingPicks.length + swappedPicks.length >= minLegs) break;
      if (!candidate || typeof candidate !== 'object') continue;
      if (isRejected(candidate) || isOutsideAllowed(candidate)) continue;
      const candidateRow = rowIdOf(candidate);
      if (candidateRow && usedRows.has(candidateRow)) continue;
      const candidateEvent = eventIdOf(candidate);
      if (candidateEvent && usedEvents.has(candidateEvent)) continue;
      swappedPicks.push(candidate);
      if (candidateRow) usedRows.add(candidateRow);
      if (candidateEvent) usedEvents.add(candidateEvent);
    }
  }

  const repaired = [...survivingPicks, ...swappedPicks];
  const shortfall = minLegs > 0 ? Math.max(0, minLegs - repaired.length) : 0;

  if (shortfall > 0) {
    // Never return a shorter ticket when the spec has a minimum: the caller keeps the
    // pre-repair ticket (with its badge and gap) instead of applying this repair.
    return {
      originalCount: picks.length,
      survivingPicks: [...picks],
      droppedPicks,
      swappedPicks,
      outcome: 'kept_pre_repair',
      isParlay: picks.length >= 2,
      downgradedToSingle: false,
      minLegsShortfall: shortfall,
    };
  }

  if (repaired.length === 0) {
    return {
      originalCount: picks.length,
      survivingPicks: [],
      droppedPicks,
      swappedPicks,
      outcome: 'all_failed',
      isParlay: false,
      downgradedToSingle: false,
      minLegsShortfall: minLegs,
    };
  }

  if (picks.length >= 2 && repaired.length === 1) {
    return {
      originalCount: picks.length,
      survivingPicks: repaired,
      droppedPicks,
      swappedPicks,
      outcome: 'downgrade_single',
      isParlay: false,
      downgradedToSingle: true,
      minLegsShortfall: 0,
    };
  }

  return {
    originalCount: picks.length,
    survivingPicks: repaired,
    droppedPicks,
    swappedPicks,
    outcome: 'drop_to_parlay',
    isParlay: repaired.length >= 2,
    downgradedToSingle: false,
    minLegsShortfall: 0,
  };
}
