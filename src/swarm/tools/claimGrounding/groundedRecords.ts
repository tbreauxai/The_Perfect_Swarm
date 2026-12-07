/**
 * Record (W-L / score) extraction and grounding against evidence and slate text.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import type { GameHeader } from '../../context/gameHeaders.ts';

import { normalizeText, rxGroup } from './groundingRules.ts';
import type { TeamDescriptor } from './groundingRules.ts';
import { findTeamMentionsInText } from './teamDescriptors.ts';

export interface GroundedRecordSet {
  allRecords: Set<string>;
  recordsByTeamKey: Map<string, Set<string>>;
  recordsByEventId: Map<string, Set<string>>;
  unscopedRecords: Set<string>;
}

function addGroundedRecordValue(
  targetSet: Set<string>,
  wStr: string | number,
  lStr: string | number,
  otlStr?: string | number
): void {
  const w = String(wStr).trim();
  const l = String(lStr).trim();
  if (!w || !l) return;
  targetSet.add(`${w}-${l}`);
  if (otlStr !== undefined && otlStr !== null && String(otlStr).trim() !== '') {
    const otl = String(otlStr).trim();
    targetSet.add(`${w}-${l}-${otl}`);
    const lNum = parseInt(l, 10);
    const otlNum = parseInt(otl, 10);
    if (Number.isFinite(lNum) && Number.isFinite(otlNum) && otlNum > 0) {
      targetSet.add(`${w}-${lNum + otlNum}`);
    }
  }
}

function extractRecordsFromSegment(seg: string): Set<string> {
  const records = new Set<string>();
  if (!seg) return records;
  const norm = normalizeText(seg);

  const prefixRx =
    /\b(?:(?:home|away|road|season|overall|last[\s_]?\d{1,2}|l\d{1,2})[\s_]+)?(?:W-L|L\d{1,2}|last[\s_]?\d{1,2}|record|ATS|SU|home|away|road|overall|form|season)\b["']?\s*[:="']?\s*(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?\b/gi;
  let m: RegExpExecArray | null;
  while ((m = prefixRx.exec(norm)) !== null) {
    addGroundedRecordValue(records, rxGroup(m, 1), rxGroup(m, 2), rxGroup(m, 3));
  }

  const suffixRx =
    /\b(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?\s*(?:L\d{1,2}|W-L|ATS|SU|record|last\s+\d+|home|away|road|overall|form|season)\b/gi;
  while ((m = suffixRx.exec(norm)) !== null) {
    addGroundedRecordValue(records, rxGroup(m, 1), rxGroup(m, 2), rxGroup(m, 3));
  }

  const jsonWinsFirstRx =
    /"(?:season_|last\d{1,2}_|home_|away_|road_)?wins"\s*:\s*(\d{1,3})[^}]{0,80}?"(?:season_|last\d{1,2}_|home_|away_|road_)?losses"\s*:\s*(\d{1,3})(?:[^}]{0,50}?"(?:otl|ties|ot_losses)"\s*:\s*(\d{1,3}))?/gi;
  while ((m = jsonWinsFirstRx.exec(norm)) !== null) {
    addGroundedRecordValue(records, rxGroup(m, 1), rxGroup(m, 2), rxGroup(m, 3));
  }

  const jsonLossesFirstRx =
    /"(?:season_|last\d{1,2}_|home_|away_|road_)?losses"\s*:\s*(\d{1,3})[^}]{0,80}?"(?:season_|last\d{1,2}_|home_|away_|road_)?wins"\s*:\s*(\d{1,3})/gi;
  while ((m = jsonLossesFirstRx.exec(norm)) !== null) {
    addGroundedRecordValue(records, rxGroup(m, 2), rxGroup(m, 1));
  }

  const jsonRecordStrRx =
    /"(?:l\d{1,2}|last_?\d{1,2}|(?:home_|away_|road_|season_|overall_)?record|wl|w_l|form)"\s*:\s*"(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?"/gi;
  while ((m = jsonRecordStrRx.exec(norm)) !== null) {
    addGroundedRecordValue(records, rxGroup(m, 1), rxGroup(m, 2), rxGroup(m, 3));
  }

  const recentRx =
    /(?:\b(?:Recent|team_games(?:\s+last[\s_]?\d{1,2})?|last[\s_]?\d{1,2})\s*:?\s*([WLOT](?:\s*[,/\s-]\s*(?:OTL|OT|[WLT]))+)|"recent_results"\s*:\s*\[([^\]]+)\])/gi;
  while ((m = recentRx.exec(norm)) !== null) {
    const rawSeq = rxGroup(m, 1) || rxGroup(m, 2) || '';
    const tokens = rawSeq.match(/\b(?:OTL|OT|[WLT])\b/gi);
    if (!tokens || tokens.length === 0) continue;
    const tally = (slice: string[]) => {
      let w = 0;
      let l = 0;
      let otl = 0;
      for (const tok of slice) {
        const up = tok.toUpperCase();
        if (up === 'W') w++;
        else if (up === 'L') l++;
        else otl++;
      }
      addGroundedRecordValue(records, w, l, otl > 0 ? otl : undefined);
    };
    tally(tokens);
    for (const k of [2, 3, 4, 5]) {
      if (tokens.length >= k) {
        tally(tokens.slice(0, k));
        tally(tokens.slice(-k));
      }
    }
  }

  return records;
}

export function resolveSegmentSideTeamKey(
  seg: string,
  eventId: string,
  headers: GameHeader[],
  candidates: TeamDescriptor[]
): string | undefined {
  if (!eventId) return undefined;
  const sideMatch = seg.match(/^(?:Home|Away)\s*(?:\(\s*(Home|Away)\s*\))?\s*[:\-]/i);
  if (!sideMatch) return undefined;
  const isHome = /^home\b/i.test(seg);
  const hdr = headers.find(h => h.eventId === eventId);
  if (!hdr) return undefined;
  const targetLabel = (isHome ? hdr.home : hdr.away).trim().toLowerCase();
  if (!targetLabel || /^(home|away|unknown|tbd)$/i.test(targetLabel)) return undefined;
  const eventCands = candidates.filter(c => c.eventIds.includes(eventId));
  const matched = eventCands.find(c =>
    c.nameAliases.includes(targetLabel) || c.allAliases.includes(targetLabel)
  );
  return matched?.key;
}

function extractGroundedRecords(
  successfulEvidence: string | undefined,
  candidates: TeamDescriptor[],
  headers: GameHeader[] = []
): GroundedRecordSet {
  const allRecords = new Set<string>();
  const recordsByTeamKey = new Map<string, Set<string>>();
  const recordsByEventId = new Map<string, Set<string>>();
  const unscopedRecords = new Set<string>();
  if (typeof successfulEvidence !== 'string' || !successfulEvidence) {
    return { allRecords, recordsByTeamKey, recordsByEventId, unscopedRecords };
  }

  const addToMapSet = (map: Map<string, Set<string>>, key: string, recs: Set<string>) => {
    let set = map.get(key);
    if (!set) {
      set = new Set<string>();
      map.set(key, set);
    }
    for (const r of recs) set.add(r);
  };

  const bindRecords = (seg: string, teamKeys: string[], eventId?: string) => {
    const recs = extractRecordsFromSegment(seg);
    if (recs.size === 0) return;
    for (const r of recs) allRecords.add(r);
    const [onlyTeamKey] = teamKeys;
    if (onlyTeamKey) {
      addToMapSet(recordsByTeamKey, onlyTeamKey, recs);
    }
    if (eventId) {
      addToMapSet(recordsByEventId, eventId, recs);
    }
    if (teamKeys.length !== 1 && !eventId) {
      for (const r of recs) unscopedRecords.add(r);
    }
  };

  let currentEventId = '';
  for (const rawLine of successfulEvidence.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const evLineMatch =
      line.match(/^EVENT\s+([a-z0-9-]+)/i) ||
      line.match(/^===\s*GAME\s+DOSSIER:\s*([a-z0-9-]+)/i) ||
      line.match(/\[(?:MATCHUP FUNDAMENTALS|MARKET MOVEMENT|INJURY(?:\s*&\s*ROSTER\s*DELTA)?):\s*([a-z0-9-]+)/i) ||
      line.match(/\bevent_id\s*=\s*([a-z0-9-]+)/i);
    if (evLineMatch && evLineMatch[1]) {
      currentEventId = evLineMatch[1].trim();
    }

    // Split multi-team lines on "Home (" / "Away (" boundaries first
    const segments = line.split(/(?=\b(?:Home|Away)\s*\()/i);
    for (const seg of segments) {
      // Also check for team-keyed JSON blocks inside snapshot Form lines
      const jsonTeamBlockRx = /"([A-Za-z0-9_.\s-]{2,30})"\s*:\s*\{/g;
      let jm: RegExpExecArray | null;
      const jsonTeamStarts: Array<{ index: number; key: string }> = [];
      while ((jm = jsonTeamBlockRx.exec(seg)) !== null) {
        const keyMentions = findTeamMentionsInText(rxGroup(jm, 1), candidates);
        const [onlyKeyMention] = keyMentions;
        if (keyMentions.length === 1 && onlyKeyMention) {
          jsonTeamStarts.push({ index: jm.index, key: onlyKeyMention.team.key });
        }
      }

      if (jsonTeamStarts.length >= 2) {
        for (let i = 0; i < jsonTeamStarts.length; i++) {
          const block = jsonTeamStarts[i];
          if (!block) continue;
          const start = block.index;
          const end = i + 1 < jsonTeamStarts.length ? (jsonTeamStarts[i + 1]?.index ?? seg.length) : seg.length;
          bindRecords(seg.slice(start, end), [block.key], currentEventId || undefined);
        }
        continue;
      }

      const mentions = findTeamMentionsInText(seg, candidates);
      let uniqueKeys = Array.from(new Set(mentions.map(m => m.team.key)));
      if (uniqueKeys.length === 0 && currentEventId) {
        const sideKey = resolveSegmentSideTeamKey(seg, currentEventId, headers, candidates);
        if (sideKey) uniqueKeys = [sideKey];
      }

      if (uniqueKeys.length >= 2 && seg.includes('|')) {
        const subSegs = seg.split('|').map(s => s.trim()).filter(Boolean);
        let boundSub = false;
        let activeLineTeamKey: string | undefined;
        for (const sub of subSegs) {
          const subMentions = findTeamMentionsInText(sub, candidates);
          let subKeys = Array.from(new Set(subMentions.map(m => m.team.key)));
          if (subKeys.length === 0 && currentEventId) {
            const subSideKey = resolveSegmentSideTeamKey(sub, currentEventId, headers, candidates);
            if (subSideKey) subKeys = [subSideKey];
          }
          if (subKeys.length === 1) {
            activeLineTeamKey = subKeys[0];
          } else if (subKeys.length >= 2) {
            activeLineTeamKey = undefined;
          }
          const subRecs = extractRecordsFromSegment(sub);
          if (subRecs.size === 0) continue;
          const resolvedKeys = subKeys.length === 1
            ? subKeys
            : (subKeys.length === 0 && activeLineTeamKey && !/^\s*(?:INJ|Injuries)\s*:/i.test(sub)
                ? [activeLineTeamKey]
                : subKeys);
          bindRecords(sub, resolvedKeys, currentEventId || undefined);
          boundSub = true;
        }
        if (boundSub) continue;
      }

      bindRecords(seg, uniqueKeys, currentEventId || undefined);
    }
  }

  return { allRecords, recordsByTeamKey, recordsByEventId, unscopedRecords };
}

export function extractGroundedRecordsWithSlate(
  successfulEvidence: string | undefined,
  slateText: string | undefined,
  candidates: TeamDescriptor[],
  headers: GameHeader[] = []
): GroundedRecordSet {
  const groundedRecords = extractGroundedRecords(successfulEvidence, candidates, headers);
  if (typeof slateText === 'string' && slateText.trim().length > 0) {
    const slateRecords = extractGroundedRecords(slateText, candidates, headers);
    for (const r of slateRecords.allRecords) groundedRecords.allRecords.add(r);
    for (const [k, recs] of slateRecords.recordsByTeamKey.entries()) {
      let set = groundedRecords.recordsByTeamKey.get(k);
      if (!set) {
        set = new Set<string>();
        groundedRecords.recordsByTeamKey.set(k, set);
      }
      for (const r of recs) set.add(r);
    }
    for (const [ev, recs] of slateRecords.recordsByEventId.entries()) {
      let set = groundedRecords.recordsByEventId.get(ev);
      if (!set) {
        set = new Set<string>();
        groundedRecords.recordsByEventId.set(ev, set);
      }
      for (const r of recs) set.add(r);
    }
    for (const r of slateRecords.unscopedRecords) groundedRecords.unscopedRecords.add(r);
  }
  return groundedRecords;
}

export function findTargetTeamsForSpan(
  clause: string,
  matchStart: number,
  matchEnd: number,
  candidates: TeamDescriptor[],
  sideHint?: string
): TeamDescriptor[] {
  if (candidates.length === 0) return [];
  const mentions = findTeamMentionsInText(clause, candidates);
  if (mentions.length > 0) {
    const preceding = mentions.filter(m => m.end <= matchStart).sort((a, b) => a.end - b.end);
    if (preceding.length > 0) {
      const nearest = preceding[preceding.length - 1];
      if (!nearest) return [];
      const group: TeamDescriptor[] = [nearest.team];
      let prev = nearest;
      for (let i = preceding.length - 2; i >= 0; i--) {
        const curr = preceding[i];
        if (!curr) break;
        const gap = clause.slice(curr.end, prev.start);
        if (/^\s*(?:,|&|\/|\band\b)\s*$/i.test(gap)) {
          if (!group.some(t => t.key === curr.team.key)) {
            group.unshift(curr.team);
          }
          prev = curr;
        } else {
          break;
        }
      }
      return group;
    }
    const following = mentions.filter(m => m.start >= matchEnd);
    if (following.length > 0) {
      following.sort((a, b) => (a.start - matchEnd) - (b.start - matchEnd));
      const [closest] = following;
      if (closest) return [closest.team];
    }
  }
  if (sideHint) {
    const hintMentions = findTeamMentionsInText(sideHint, candidates);
    const [hintMatch] = hintMentions;
    if (hintMatch) return [hintMatch.team];
  }
  return [];
}

export function isRecordGrounded(
  w: string,
  l: string,
  otl: string | undefined,
  team: TeamDescriptor | undefined,
  groundedRecords?: GroundedRecordSet
): boolean {
  if (!groundedRecords) return false;
  const fullKey = otl ? `${w}-${l}-${otl}` : `${w}-${l}`;
  const shortKey = `${w}-${l}`;
  const hasRec = (set?: Set<string>): boolean =>
    Boolean(set && (set.has(fullKey) || (!otl && set.has(shortKey))));

  if (team) {
    const teamSet = groundedRecords.recordsByTeamKey.get(team.key);
    if (teamSet && teamSet.size > 0) {
      return hasRec(teamSet);
    }
    const teamEventSets = team.eventIds
      .map(id => groundedRecords.recordsByEventId.get(id))
      .filter((s): s is Set<string> => Boolean(s && s.size > 0));
    if (teamEventSets.length > 0) {
      return teamEventSets.some(s => hasRec(s));
    }
    return hasRec(groundedRecords.unscopedRecords);
  }

  return hasRec(groundedRecords.allRecords);
}
