/**
 * Steam entry and injury balance line parsing.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import type { GameHeader } from '../../context/gameHeaders.ts';
import { matchTeamByLabel } from '../injuryAttribution.ts';
import type { AuthoritativeInjury } from '../injuryAttribution.ts';

import { normalizeText, rxGroup } from './groundingRules.ts';
import type { TeamDescriptor } from './groundingRules.ts';
import { cleanSteamTeamLabel, descriptorMatchesHeaderSide, extractImpliedShiftPpFromParen, extractLineEventId, extractSpreadShiftPtsFromParen } from './steamParsing.ts';
import type { ParsedInjuryBalanceEntry, ParsedSteamEntry } from './steamParsing.ts';
import { descriptorFromEntry, findTeamMentionsInText } from './teamDescriptors.ts';

export function parseSteamEntriesFromEvidence(
  successfulEvidence: string,
  headers: GameHeader[],
  candidates: TeamDescriptor[]
): ParsedSteamEntry[] {
  const entries: ParsedSteamEntry[] = [];
  if (!successfulEvidence) return entries;

  let currentEventId: string | undefined = headers.length === 1 ? headers[0]?.eventId : undefined;
  for (const rawLine of successfulEvidence.split(/\r?\n/)) {
    const line = normalizeText(rawLine.trim());
    if (!line) continue;
    const lineEv = extractLineEventId(line);
    if (lineEv) currentEventId = lineEv;
    if (!/\b(?:TOWARD|AGAINST|Steam:)/i.test(line)) continue;

    const eventId = lineEv || currentEventId;
    const eventCands = eventId
      ? candidates.filter(c => c.eventIds.length === 0 || c.eventIds.includes(eventId))
      : candidates;
    const pool = eventCands.length > 0 ? eventCands : candidates;
    const hdr = eventId ? headers.find(h => h.eventId === eventId) : undefined;
    const headerMarketMatch = line.match(/\[MARKET\s+MOVEMENT:[^|\]]+\|\s*(spread|total|moneyline|ml|h2h)\b/i);
    const headerMarketKind: 'moneyline' | 'spread' | 'total' | undefined = headerMarketMatch
      ? (/^(?:ml|moneyline|h2h)$/i.test(rxGroup(headerMarketMatch, 1))
          ? 'moneyline'
          : (rxGroup(headerMarketMatch, 1).toLowerCase() as 'spread' | 'total'))
      : undefined;

    for (const seg of line.split(/;\s+/)) {
      let matchedStructured = false;
      const twoWayRx =
        /\bTOWARD\s+(home|away)\s+([^|(;\n]+?)(?:\s*(\([^)\n]*\)))?\s*\|\s*AGAINST\s+(home|away)\s+([^|(\n;]+?)(?:\s*(\([^)\n]*\)))?(?=$|;|\n|\s*\|)/gi;
      let m: RegExpExecArray | null;
      while ((m = twoWayRx.exec(seg)) !== null) {
        matchedStructured = true;
        const towardRole = rxGroup(m, 1).toLowerCase() as 'home' | 'away';
        const towardRaw = rxGroup(m, 2).trim();
        const towardParen = rxGroup(m, 3) || '';
        const againstRole = rxGroup(m, 4).toLowerCase() as 'home' | 'away';
        const againstRaw = rxGroup(m, 5).trim();
        const againstParen = rxGroup(m, 6) || '';
        const towardTeam = cleanSteamTeamLabel(towardRaw);
        const againstTeam = cleanSteamTeamLabel(againstRaw);
        const shiftCandidates = [
          extractImpliedShiftPpFromParen(towardParen),
          extractImpliedShiftPpFromParen(againstParen)
        ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        const impliedShiftPp = shiftCandidates.length > 0 ? Math.max(...shiftCandidates) : undefined;
        const spreadCandidates = [
          extractSpreadShiftPtsFromParen(towardParen, towardRaw),
          extractSpreadShiftPtsFromParen(againstParen, againstRaw)
        ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        const spreadShiftPts = spreadCandidates.length > 0 ? Math.max(...spreadCandidates) : undefined;
        const marketKind: 'moneyline' | 'spread' =
          /\bML\b/i.test(`${towardRaw} ${againstRaw}`) || /(?:%\s*imp|pp\s*implied)/i.test(`${towardParen} ${againstParen}`) ? 'moneyline' : 'spread';
        const towardEntry = matchTeamByLabel(towardTeam);
        const towardDesc = findTeamMentionsInText(towardTeam, pool)[0]?.team || (towardEntry ? descriptorFromEntry(towardEntry) : undefined);
        const againstEntry = matchTeamByLabel(againstTeam);
        const againstDesc = findTeamMentionsInText(againstTeam, pool)[0]?.team || (againstEntry ? descriptorFromEntry(againstEntry) : undefined);
        entries.push({
          ...(eventId ? { eventId } : {}),
          marketKind,
          towardRole,
          towardTeam,
          ...(towardDesc ? { towardDesc } : {}),
          againstRole,
          againstTeam,
          ...(againstDesc ? { againstDesc } : {}),
          ...(impliedShiftPp !== undefined ? { impliedShiftPp } : {}),
          ...(spreadShiftPts !== undefined && marketKind === 'spread' ? { spreadShiftPts } : {})
        });
      }

      const totalRx = /\bTOWARD\s+(over|under)\b([^;\n]*)/gi;
      while ((m = totalRx.exec(seg)) !== null) {
        matchedStructured = true;
        const towardRole = rxGroup(m, 1).toLowerCase() as 'over' | 'under';
        const tail = rxGroup(m, 2) || '';
        const totalShiftPts = extractSpreadShiftPtsFromParen(tail, m[0], 400);
        entries.push({
          ...(eventId ? { eventId } : {}),
          marketKind: 'total',
          towardRole,
          towardTeam: towardRole === 'over' ? 'Over' : 'Under',
          againstRole: towardRole === 'over' ? 'under' : 'over',
          againstTeam: towardRole === 'over' ? 'Under' : 'Over',
          ...(totalShiftPts !== undefined ? { totalShiftPts } : {})
        });
      }

      if (!matchedStructured) {
        const oneWayToward = /\bTOWARD\s+(home|away)\s+([^|(;\n]+?)(?:\s*(\([^)\n]*\)))?(?=$|;|\n|\s*\|)/i.exec(seg);
        const legacySteam = !oneWayToward ? /\bSteam:\s*(home|away)\s+([^(\n;]+?)(?:\s*(\([^)\n]*\)))?(?=$|;|\n|\s*\|)/i.exec(seg) : null;
        const oneWayAgainst = !oneWayToward && !legacySteam
          ? /\bAGAINST\s+(home|away)\s+([^|(;\n]+?)(?:\s*(\([^)\n]*\)))?(?=$|;|\n|\s*\|)/i.exec(seg)
          : null;
        const sm = oneWayToward || legacySteam;
        if (sm) {
          const towardRole = rxGroup(sm, 1).toLowerCase() as 'home' | 'away';
          const towardRaw = rxGroup(sm, 2).trim();
          const towardParen = rxGroup(sm, 3) || '';
          const towardTeam = cleanSteamTeamLabel(towardRaw);
          const againstRole: 'home' | 'away' = towardRole === 'home' ? 'away' : 'home';
          const againstTeam = hdr ? (againstRole === 'home' ? hdr.home : hdr.away) : undefined;
          const impliedShiftPp = extractImpliedShiftPpFromParen(towardParen);
          const spreadShiftPts = extractSpreadShiftPtsFromParen(towardParen, towardRaw);
          const marketKind: 'moneyline' | 'spread' =
            /\bML\b/i.test(towardRaw) || /(?:%\s*imp|pp\s*implied)/i.test(towardParen) ? 'moneyline' : 'spread';
          const towardDesc = findTeamMentionsInText(towardTeam, pool)[0]?.team;
          const againstDesc = againstTeam ? findTeamMentionsInText(againstTeam, pool)[0]?.team : undefined;
          entries.push({
            ...(eventId ? { eventId } : {}),
            marketKind,
            towardRole,
            towardTeam,
            ...(towardDesc ? { towardDesc } : {}),
            againstRole,
            ...(againstTeam ? { againstTeam } : {}),
            ...(againstDesc ? { againstDesc } : {}),
            ...(impliedShiftPp !== undefined ? { impliedShiftPp } : {}),
            ...(spreadShiftPts !== undefined && marketKind === 'spread' ? { spreadShiftPts } : {})
          });
        } else if (oneWayAgainst) {
          const againstRole = rxGroup(oneWayAgainst, 1).toLowerCase() as 'home' | 'away';
          const againstRaw = rxGroup(oneWayAgainst, 2).trim();
          const againstParen = rxGroup(oneWayAgainst, 3) || '';
          const againstTeam = cleanSteamTeamLabel(againstRaw);
          const towardRole: 'home' | 'away' = againstRole === 'home' ? 'away' : 'home';
          const towardTeam = hdr ? (towardRole === 'home' ? hdr.home : hdr.away) : undefined;
          const impliedShiftPp = extractImpliedShiftPpFromParen(againstParen);
          const spreadShiftPts = extractSpreadShiftPtsFromParen(againstParen, againstRaw);
          const marketKind: 'moneyline' | 'spread' =
            /\bML\b/i.test(againstRaw) || /(?:%\s*imp|pp\s*implied)/i.test(againstParen) ? 'moneyline' : 'spread';
          const againstEntry = matchTeamByLabel(againstTeam);
          const againstDesc = findTeamMentionsInText(againstTeam, pool)[0]?.team || (againstEntry ? descriptorFromEntry(againstEntry) : undefined);
          const towardDesc = towardTeam ? findTeamMentionsInText(towardTeam, pool)[0]?.team : undefined;
          entries.push({
            ...(eventId ? { eventId } : {}),
            marketKind,
            towardRole,
            ...(towardTeam ? { towardTeam } : {}),
            ...(towardDesc ? { towardDesc } : {}),
            againstRole,
            againstTeam,
            ...(againstDesc ? { againstDesc } : {}),
            ...(impliedShiftPp !== undefined ? { impliedShiftPp } : {}),
            ...(spreadShiftPts !== undefined && marketKind === 'spread' ? { spreadShiftPts } : {})
          });
        } else if (/\bSteam:\s*neutral\b/i.test(seg)) {
          const hasNeutralZero =
            /\(\s*0(?:\.0+)?\s*(?:pts?|points?)?\s*\)/i.test(seg) ||
            /\bDelta:\s*0(?:\.0+)?\b/i.test(line) ||
            /\bSteam:\s*neutral\s*(?:$|\||,|;|\()/i.test(seg);
          if (hasNeutralZero) {
            const inferredMarketKind: 'moneyline' | 'spread' | 'total' =
              headerMarketKind ||
              (/\b(?:total|o\/u|over|under)\b/i.test(line)
                ? 'total'
                : (/\b(?:ml|moneyline|h2h)\b/i.test(line) ? 'moneyline' : 'spread'));
            entries.push({
              ...(eventId ? { eventId } : {}),
              marketKind: inferredMarketKind,
              isNeutral: true,
              genericNeutral: !headerMarketKind
            });
          }
        }
      }
    }
  }
  return entries;
}

export function parseInjuryBalanceFromEvidence(
  successfulEvidence: string,
  headers: GameHeader[],
  allInjuries: AuthoritativeInjury[],
  candidates: TeamDescriptor[]
): Map<string, ParsedInjuryBalanceEntry> {
  const byEvent = new Map<string, ParsedInjuryBalanceEntry>();
  if (successfulEvidence) {
    let currentEventId: string | undefined = headers.length === 1 ? headers[0]?.eventId : undefined;
    for (const rawLine of successfulEvidence.split(/\r?\n/)) {
      const line = normalizeText(rawLine.trim());
      if (!line) continue;
      const lineEv = extractLineEventId(line);
      if (lineEv) currentEventId = lineEv;
      const lineEventId = lineEv || currentEventId;
      const sm = line.match(
        /Summary:\s*(.+?)\s*\((\d+)\s+OUT(?:\s*\[[^\]]*\])?,\s*(\d+)\s+Q\)\s+vs\s+(.+?)\s*\((\d+)\s+OUT(?:\s*\[[^\]]*\])?,\s*(\d+)\s+Q\)\s*\|\s*Health\s+Balance:\s*(symmetric|home_advantage|away_advantage|conditional_home_advantage|conditional_away_advantage|uncertain_questionable|single_team_only)/i
      );
      if (sm && lineEventId) {
        const eventId = lineEventId;
        byEvent.set(eventId, {
          eventId,
          homeTeam: rxGroup(sm, 1).trim(),
          homeOut: Number(rxGroup(sm, 2)),
          homeQ: Number(rxGroup(sm, 3)),
          awayTeam: rxGroup(sm, 4).trim(),
          awayOut: Number(rxGroup(sm, 5)),
          awayQ: Number(rxGroup(sm, 6)),
          healthBalance: rxGroup(sm, 7).toLowerCase() as ParsedInjuryBalanceEntry['healthBalance']
        });
      } else if (lineEventId && !byEvent.has(lineEventId)) {
        const hbOnly = line.match(
          /\bHealth\s+Balance:\s*(symmetric|home_advantage|away_advantage|conditional_home_advantage|conditional_away_advantage|uncertain_questionable|single_team_only)\b/i
        );
        if (hbOnly) {
          const eventId = lineEventId;
          const hdr = headers.find(h => h.eventId === eventId);
          byEvent.set(eventId, {
            eventId,
            homeTeam: hdr?.home,
            homeOut: 0,
            homeQ: 0,
            awayTeam: hdr?.away,
            awayOut: 0,
            awayQ: 0,
            healthBalance: rxGroup(hbOnly, 1).toLowerCase() as ParsedInjuryBalanceEntry['healthBalance']
          });
        }
      }
    }
  }

  for (const h of headers) {
    if (!h.eventId || byEvent.has(h.eventId)) continue;
    const evInjuries = allInjuries.filter(inj => inj.eventId === h.eventId);
    if (evInjuries.length === 0) continue;
    const eventCands = candidates.filter(c => c.eventIds.length === 0 || c.eventIds.includes(h.eventId));
    const pool = eventCands.length > 0 ? eventCands : candidates;
    let homeOut = 0;
    let homeQ = 0;
    let awayOut = 0;
    let awayQ = 0;
    let homeSeen = false;
    let awaySeen = false;
    for (const inj of evInjuries) {
      const injDesc = inj.teamEntry
        ? descriptorFromEntry(inj.teamEntry, [h.eventId])
        : findTeamMentionsInText(inj.teamLabel, pool)[0]?.team;
      const isHome = descriptorMatchesHeaderSide(injDesc, h.home, pool) || normalizeText(inj.teamLabel).toLowerCase() === normalizeText(h.home).toLowerCase();
      const isAway = !isHome && (descriptorMatchesHeaderSide(injDesc, h.away, pool) || normalizeText(inj.teamLabel).toLowerCase() === normalizeText(h.away).toLowerCase());
      const isOut = /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status);
      const isQ = /^(?:Q|QUESTIONABLE|DOUBTFUL|DAY-TO-DAY|GTD)$/i.test(inj.status);
      if (isHome) {
        homeSeen = true;
        if (isOut) homeOut++;
        else if (isQ) homeQ++;
      } else if (isAway) {
        awaySeen = true;
        if (isOut) awayOut++;
        else if (isQ) awayQ++;
      }
    }
    if (!homeSeen || !awaySeen) continue;
    const homeTotal = homeOut + homeQ;
    const awayTotal = awayOut + awayQ;
    const homeNominalBetter = (awayOut - homeOut >= 2) || (awayTotal - homeTotal >= 2 && homeQ === 0);
    const awayNominalBetter = (homeOut - awayOut >= 2) || (homeTotal - awayTotal >= 2 && awayQ === 0);
    const isFootball = /^(?:nfl|ncaaf|college-football)-|\b(?:nfl|ncaaf|americanfootball_nfl|americanfootball_ncaaf)\b/i.test(`${h.sport || ''} ${h.eventId}`);
    const qCap = isFootball ? 3 : 2;
    let healthBalance: ParsedInjuryBalanceEntry['healthBalance'];
    if (homeNominalBetter && !awayNominalBetter) {
      if (homeQ >= qCap) {
        healthBalance = (awayOut - homeOut >= 6 && homeQ === qCap) ? 'conditional_home_advantage' : 'uncertain_questionable';
      } else {
        healthBalance = 'home_advantage';
      }
    } else if (awayNominalBetter && !homeNominalBetter) {
      if (awayQ >= qCap) {
        healthBalance = (homeOut - awayOut >= 6 && awayQ === qCap) ? 'conditional_away_advantage' : 'uncertain_questionable';
      } else {
        healthBalance = 'away_advantage';
      }
    } else if (homeQ >= qCap && awayQ >= qCap) {
      healthBalance = 'uncertain_questionable';
    } else {
      healthBalance = 'symmetric';
    }
    byEvent.set(h.eventId, {
      eventId: h.eventId,
      homeTeam: h.home,
      homeOut,
      homeQ,
      awayTeam: h.away,
      awayOut,
      awayQ,
      healthBalance
    });
  }

  return byEvent;
}
