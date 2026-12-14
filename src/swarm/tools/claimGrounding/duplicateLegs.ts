/**
 * Intra-seat duplicate leg detection.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { getEventIdForPick, parseGameHeaders } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { extractRowOptions } from '../marketRowBinding.ts';
import type { RowOptionEntry } from '../marketRowBinding.ts';

import { buildTeamDescriptors, findTeamMentionsInText } from './teamDescriptors.ts';
import { rxGroup } from './groundingRules.ts';

export interface DedupePicksOptions {
  /** The SGP caller already pairs these legs, so same-game legs may stay. */
  allowSameGame?: boolean;
  /** Events whose legs the SGP pairing needs; never dropped by this pass. */
  sgpEventIds?: string[];
}

export type PickMarketFamily = 'moneyline' | 'spread' | 'total' | 'prop' | 'other';

/** Market family for the SGP-aware dedupe key (event + family). */
export function pickMarketFamily(pk: any): PickMarketFamily {
  if (!pk || typeof pk !== 'object') return 'other';
  if (pk.player_id || pk.playerId || pk.playerName || pk.player || pk.stat_category || pk.propType) {
    return 'prop';
  }
  const text = [pk.marketFamily, pk.market, pk.pickName, pk.pick, pk.side, pk.selection, pk.market_type]
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  if (/moneyline|money line|\bml\b|\bh2h\b/.test(text)) return 'moneyline';
  if (/spread|handicap|run line|puck line/.test(text)) return 'spread';
  if (/total|over\/under|\bo\/u\b|\bover\b|\bunder\b/.test(text)) return 'total';
  if (/prop|player/.test(text)) return 'prop';
  return 'other';
}

const propIdentity = (pk: any): string => {
  const raw = pk?.player_id ?? pk?.playerId ?? pk?.playerName ?? pk?.player ?? pk?.propPlayer ?? '';
  return String(raw || '').trim().toLowerCase().replace(/\s+/g, '_');
};

export interface IntraSeatDuplicateLegViolation {
  seat: string;
  eventId: string;
  rows: string[];
  sides: string[];
}

export interface IntraSeatDuplicateLegsResult {
  pass: boolean;
  flags: string[];
  violations: IntraSeatDuplicateLegViolation[];
  feedback?: string;
}

/**
 * Enforces the hard distinct-game constraint: never keep two legs from the same
 * `event_id` (or opposing sides of the same matchup), and cap parlay legs at the
 * number of distinct qualifying games on the slate (or 1 if only 1 game qualifies).
 */
export function dedupePicksByDistinctEventId<T = any>(
  picks: T[],
  headers: GameHeader[] = [],
  slateText: string = '',
  maxLegs?: number,
  options: DedupePicksOptions = {}
): T[] {
  if (!Array.isArray(picks) || picks.length === 0) return [];
  const rowMap = extractRowOptions(slateText ? [slateText] : [], headers);
  const distinctHeaderEvents = new Set(headers.map(h => h?.eventId).filter(Boolean));
  const sorted = [...picks].sort((a: any, b: any) => {
    const ca = typeof a?.confidence === 'number' && Number.isFinite(a.confidence) ? a.confidence : 0;
    const cb = typeof b?.confidence === 'number' && Number.isFinite(b.confidence) ? b.confidence : 0;
    return cb - ca;
  });

  const allowSameGame = options.allowSameGame === true;
  const sgpEventIds = new Set(
    (Array.isArray(options.sgpEventIds) ? options.sgpEventIds : [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const seenKeys = new Set<string>();
  const kept: T[] = [];
  for (const pk of sorted) {
    if (!pk || typeof pk !== 'object') continue;
    const rowIdMatch = typeof (pk as any).row === 'string' ? (pk as any).row.trim().toUpperCase().match(/^R\d+$/) : null;
    const rowId = rowIdMatch ? rowIdMatch[0] : undefined;
    const evId =
      getEventIdForPick(pk, headers) ||
      (rowId ? rowMap.get(rowId)?.eventId : undefined) ||
      String((pk as any).event_id || (pk as any).eventId || (pk as any).game_id || '').trim() ||
      undefined;
    if (evId) {
      const normEvent = evId.toLowerCase();
      // A leg the SGP pairing needs is never dropped here.
      if (sgpEventIds.has(normEvent)) {
        kept.push(pk);
        continue;
      }
      // Event + market family: same-game legs survive only when the SGP caller
      // allows them; otherwise the legacy one-leg-per-event rule still applies.
      const family = pickMarketFamily(pk);
      const key = allowSameGame
        ? `${normEvent}|${family}${family === 'prop' ? `:${propIdentity(pk)}` : ''}`
        : normEvent;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    kept.push(pk);
  }

  const distinctSlateCap = distinctHeaderEvents.size > 0 ? distinctHeaderEvents.size : kept.length;
  const cap = allowSameGame || sgpEventIds.size > 0 ? kept.length : distinctSlateCap;
  const effectiveCap = typeof maxLegs === 'number' && maxLegs > 0
    ? Math.min(maxLegs, cap)
    : cap;
  return kept.slice(0, Math.max(1, effectiveCap));
}

/**
 * P0-4: Scopes `duplicate_leg` strictly within a SINGLE seat's picks[] (or the compiled picks[]).
 * Two different proposer seats agreeing on the same row/side (e.g. a1: R39, a2: R39) is consensus,
 * NEVER `duplicate_leg`. Triggers ONLY when a single seat's picks[] (or compiled picks[]) contains
 * >= 2 legs sharing the same canonical event_id.
 */
export function detectIntraSeatDuplicateLegs(
  input: {
    seatReports?: Array<{ seat?: string; role?: string; picks?: any[] }>;
    picks?: any[];
  },
  headers: GameHeader[] = [],
  slateText?: string,
  rowMapOverride?: Map<string, RowOptionEntry>
): IntraSeatDuplicateLegsResult {
  const effectiveHeaders = headers.length > 0 ? headers : parseGameHeaders(slateText);
  const rowMap = rowMapOverride ?? extractRowOptions(slateText ? [slateText] : [], effectiveHeaders);
  // Also index compact "EVENT <id>" + "R<n>: <side>" lines if not already in rowMap
  if (typeof slateText === 'string' && slateText.trim()) {
    let curEv = '';
    for (const rawLine of slateText.split(/\r?\n/)) {
      const line = rawLine.trim();
      const evM = line.match(/^EVENT\s+([a-z0-9-]+)/i);
      if (evM?.[1]) {
        curEv = evM[1].trim();
        continue;
      }
      if (!curEv) continue;
      const rx = /\b(R\d+)\s*:\s*([^|\n]+)/gi;
      let rm: RegExpExecArray | null;
      while ((rm = rx.exec(line)) !== null) {
        const rid = rxGroup(rm, 1).toUpperCase();
        const existing = rowMap.get(rid);
        if (!existing || !existing.eventId) {
          rowMap.set(rid, { rowId: rid, eventId: curEv, text: existing?.text || rxGroup(rm, 2).trim() });
        }
      }
    }
  }
  const candidates = buildTeamDescriptors(effectiveHeaders, [], effectiveHeaders.length > 0);

  const resolveCanonicalEventIdForPick = (pk: any): { eventId?: string; rowId?: string; side: string } => {
    if (!pk) return { side: '' };
    if (typeof pk === 'string') {
      const rMatch = pk.match(/\b(R\d+)\b/i);
      const rowId = rMatch ? rxGroup(rMatch, 1).toUpperCase() : undefined;
      const rowEntry = rowId ? rowMap.get(rowId) : undefined;
      let eventId = rowEntry?.eventId;
      if (!eventId) {
        const tm = findTeamMentionsInText(pk, candidates)[0]?.team;
        if (tm && tm.eventIds.length === 1) eventId = tm.eventIds[0];
      }
      return { ...(eventId ? { eventId } : {}), ...(rowId ? { rowId } : {}), side: pk.trim() };
    }
    if (typeof pk !== 'object') return { side: '' };

    const rawRow = pk.row ?? pk.Row ?? pk.rowId ?? pk.id ?? pk.ID;
    const rawSide = [pk.side, pk.pick, pk.selection, pk.team, pk.Side, pk.Pick]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .join(' ')
      .trim();
    const rowIdFromField = typeof rawRow === 'string' && /^R\d+$/i.test(rawRow.trim())
      ? rawRow.trim().toUpperCase()
      : undefined;
    const rowIdFromSide = !rowIdFromField ? rawSide.match(/\b(R\d+)\b/i)?.[1]?.toUpperCase() : undefined;
    const rowId = rowIdFromField || rowIdFromSide;

    const explicitEventId = typeof pk.event_id === 'string' && pk.event_id.trim()
      ? pk.event_id.trim()
      : (typeof pk.eventId === 'string' && pk.eventId.trim()
        ? pk.eventId.trim()
        : (typeof pk.game_id === 'string' && pk.game_id.trim() ? pk.game_id.trim() : undefined));
    const rowEntry = rowId ? rowMap.get(rowId) : undefined;
    let eventId = explicitEventId || rowEntry?.eventId;
    if (!eventId && rawSide) {
      const tm = findTeamMentionsInText(rawSide, candidates)[0]?.team;
      if (tm && tm.eventIds.length === 1) eventId = tm.eventIds[0];
    }
    return { ...(eventId ? { eventId } : {}), ...(rowId ? { rowId } : {}), side: rawSide || rowId || '' };
  };

  const buckets: Array<{ seat: string; picks: any[] }> = [];
  if (Array.isArray(input?.seatReports) && input.seatReports.length > 0) {
    input.seatReports.forEach((rep, idx) => {
      const picks = Array.isArray(rep?.picks) ? rep.picks : [];
      if (picks.length >= 2) {
        buckets.push({
          seat: String(rep?.seat || rep?.role || `seat_${idx + 1}`),
          picks
        });
      }
    });
  } else if (Array.isArray(input?.picks) && input.picks.length >= 2) {
    buckets.push({ seat: 'compiled', picks: input.picks });
  }

  const violations: IntraSeatDuplicateLegViolation[] = [];
  for (const bucket of buckets) {
    const byEvent = new Map<string, { rows: string[]; sides: string[] }>();
    for (const pk of bucket.picks) {
      const resolved = resolveCanonicalEventIdForPick(pk);
      if (!resolved.eventId) continue;
      const normEv = resolved.eventId.toLowerCase();
      let entry = byEvent.get(normEv);
      if (!entry) {
        entry = { rows: [], sides: [] };
        byEvent.set(normEv, entry);
      }
      if (resolved.rowId) entry.rows.push(resolved.rowId);
      if (resolved.side) entry.sides.push(resolved.side);
      else entry.sides.push(resolved.rowId || resolved.eventId);
    }

    for (const [normEv, info] of byEvent.entries()) {
      const legCount = Math.max(info.rows.length, info.sides.length);
      if (legCount >= 2) {
        const canonicalEv =
          effectiveHeaders.find(h => h.eventId.toLowerCase() === normEv)?.eventId || normEv;
        violations.push({
          seat: bucket.seat,
          eventId: canonicalEv,
          rows: info.rows,
          sides: info.sides
        });
      }
    }
  }

  if (violations.length === 0) {
    return { pass: true, flags: [], violations: [] };
  }

  const desc = violations
    .map(v => `${v.seat} has ${Math.max(v.rows.length, v.sides.length)} legs on ${v.eventId} (${(v.rows.length > 0 ? v.rows : v.sides).join(', ')})`)
    .join('; ');

  return {
    pass: false,
    flags: ['duplicate_leg'],
    violations,
    feedback: `Veto (duplicate_leg): ${desc}.`
  };
}
