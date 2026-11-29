import type { GameHeader } from '../context/gameHeaders.ts';
import { pickMatchesVetoedTarget, type VetoedLegTarget } from '../tools/claimGrounding.ts';

export type LegRepairMode = 'off' | 'shadow' | 'apply';

export function readLegRepairMode(env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}): LegRepairMode {
  const raw = String(env.SWARM_LEG_REPAIR_DET || '').trim().toLowerCase();
  if (raw === '1') return 'apply';
  if (raw === 'shadow') return 'shadow';
  return 'off';
}

export type LegRepairOutcome = 'no_change' | 'drop_to_parlay' | 'downgrade_single' | 'all_failed';

export interface DeterministicLegRepairPlan {
  originalCount: number;
  survivingPicks: any[];
  droppedPicks: any[];
  outcome: LegRepairOutcome;
  isParlay: boolean;
  downgradedToSingle: boolean;
}

export function planDeterministicLegRepair(params: {
  picks: any[];
  rejectedTargets?: VetoedLegTarget[];
  allowedRows?: string[];
  headers?: GameHeader[];
}): DeterministicLegRepairPlan {
  const picks = Array.isArray(params.picks) ? params.picks : [];
  const rejectedTargets = Array.isArray(params.rejectedTargets) ? params.rejectedTargets : [];
  const allowedSet = Array.isArray(params.allowedRows) && params.allowedRows.length > 0
    ? new Set(params.allowedRows.map(r => String(r || '').trim().toUpperCase()).filter(Boolean))
    : null;

  const survivingPicks: any[] = [];
  const droppedPicks: any[] = [];

  for (const pk of picks) {
    const matchesRejected = rejectedTargets.some(t => pickMatchesVetoedTarget(pk, t));
    let outsideAllowed = false;
    if (!matchesRejected && allowedSet && pk && typeof pk === 'object') {
      const rowId = String(pk.row || pk.rowId || pk.id || '').trim().toUpperCase();
      if (rowId && /^R\d+$/.test(rowId) && !allowedSet.has(rowId)) {
        outsideAllowed = true;
      }
    }
    if (matchesRejected || outsideAllowed) {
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
      outcome: 'no_change',
      isParlay: picks.length >= 2,
      downgradedToSingle: false
    };
  }

  if (survivingPicks.length === 0) {
    return {
      originalCount: picks.length,
      survivingPicks: [],
      droppedPicks,
      outcome: 'all_failed',
      isParlay: false,
      downgradedToSingle: false
    };
  }

  if (picks.length >= 2 && survivingPicks.length === 1) {
    return {
      originalCount: picks.length,
      survivingPicks,
      droppedPicks,
      outcome: 'downgrade_single',
      isParlay: false,
      downgradedToSingle: true
    };
  }

  return {
    originalCount: picks.length,
    survivingPicks,
    droppedPicks,
    outcome: 'drop_to_parlay',
    isParlay: survivingPicks.length >= 2,
    downgradedToSingle: false
  };
}
