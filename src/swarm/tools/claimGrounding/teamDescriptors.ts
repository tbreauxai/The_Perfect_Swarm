/**
 * Team descriptor building, mention matching and injury coverage checks.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import type { GameHeader } from '../../context/gameHeaders.ts';
import { ESPN_TEAMS, isExplicitNonProSportHint, matchTeamByLabel, normalizeSportHint } from '../injuryAttribution.ts';
import type { AuthoritativeInjury, EspnTeamEntry } from '../injuryAttribution.ts';

import { isInjuryUnknownOrUnavailable, isMissingInjurySummary } from '../../injuryState.ts';
import { escapeRegex, normalizeText, rxGroup } from './groundingRules.ts';
import type { TeamDescriptor } from './groundingRules.ts';

const POSITIVE_HEALTH_CLAIM_REGEX =
  /\b(?:(?:relatively|mostly|largely|fairly|pretty|generally|completely|fully|entirely|remarkably|notably|comparatively)\s+healthy|healthy\s+at\s+(?:forward|forwards|defense|defensemen|guard|guards|wing|wings|center|goalie|goaltending|offense|backcourt|frontcourt|lineup|roster|skill\s+positions)|healthy\s+(?:roster|lineup|core|rotation|forward\s+group|forwards|defense|backcourt|frontcourt|starting\s+five|starting\s+lineup)|clean\s+bill\s+of\s+health|at\s+full\s+strength|full\s+health|injury[- ]free|no\s+(?:major|significant|key|notable)\s+injuries|intact\s+(?:roster|lineup|forward\s+group|core))\b/gi;

const NEGATED_OR_POLICY_HEALTH_PREFIX_REGEX =
  /\b(?:not|never|hardly|barely|far\s+from|isn't|aren't|is\s+not|are\s+not|no\s+longer|do\s+not\s+call|don't\s+call|cannot\s+be\s+called|can't\s+be\s+called)\b[^.;,]{0,30}$/i;

export const SPORTS_CONTEXT_REGEX =
  /\b(?:forward|forwards|defense|defensemen|guard|guards|wing|wings|center|goalie|goaltending|netminder|qb|quarterback|backcourt|frontcourt|roster|lineup|starting\s+five|injur(?:y|ies|ed)|matchup|slate|parlay|moneyline|puckline|spread|nhl|nba|nfl|mlb|team|teams|game|games|bet|bets|leg|legs|pick|picks)\b/i;

export function descriptorFromEntry(entry: EspnTeamEntry, eventIds: string[] = []): TeamDescriptor {
  const nameAliases = Array.from(
    new Set(
      [
        entry.name.toLowerCase(),
        entry.city.toLowerCase(),
        entry.nickname.toLowerCase(),
        ...entry.aliases.filter(a => a.length >= 4)
      ].filter(Boolean)
    )
  );
  const abbrAliases = Array.from(new Set([entry.abbr.toUpperCase()].filter(Boolean)));
  return {
    key: `${entry.sport}:${entry.abbr}`.toLowerCase(),
    label: `${entry.name} (${entry.abbr})`,
    abbr: entry.abbr,
    sport: entry.sport,
    nameAliases,
    abbrAliases,
    allAliases: Array.from(new Set([...nameAliases, entry.abbr.toLowerCase()])),
    eventIds
  };
}

const COLLEGE_STOP_TOKENS = new Set([
  'state', 'tech', 'university', 'college', 'north', 'south', 'east', 'west',
  'central', 'western', 'eastern', 'northern', 'southern', 'golden', 'blue',
  'red', 'green', 'black', 'white', 'crimson', 'city', 'team'
]);

function descriptorFromLabel(rawLabel: string, sportHint?: string, eventIds: string[] = []): TeamDescriptor | null {
  const clean = rawLabel.trim();
  if (!clean || /^(away|home|unknown|tbd)$/i.test(clean)) return null;
  const entry = matchTeamByLabel(clean, sportHint);
  if (entry) return descriptorFromEntry(entry, eventIds);
  const lower = clean.toLowerCase();
  const rawTokens = lower.split(/\s+/).filter(t => t.length >= 3 && !COLLEGE_STOP_TOKENS.has(t));
  const nameAliases = Array.from(new Set([lower, ...rawTokens]));
  const abbrMatch = clean.match(/\b([A-Z]{2,4})\b/);
  return {
    key: `raw:${lower}`,
    label: clean,
    abbr: abbrMatch ? rxGroup(abbrMatch, 1) : undefined,
    ...(sportHint ? { sport: sportHint.toLowerCase() } : {}),
    nameAliases,
    abbrAliases: abbrMatch ? [rxGroup(abbrMatch, 1)] : [],
    allAliases: Array.from(new Set([...nameAliases, ...(abbrMatch ? [rxGroup(abbrMatch, 1).toLowerCase()] : [])])),
    eventIds
  };
}

export function buildTeamDescriptors(
  headers: GameHeader[],
  injuries: AuthoritativeInjury[],
  hasSportsSignal: boolean
): TeamDescriptor[] {
  const map = new Map<string, TeamDescriptor>();
  const addDesc = (desc: TeamDescriptor | null) => {
    if (!desc) return;
    const existing = map.get(desc.key);
    if (!existing) {
      map.set(desc.key, desc);
      return;
    }
    for (const ev of desc.eventIds) {
      if (ev && !existing.eventIds.includes(ev)) existing.eventIds.push(ev);
    }
  };

  for (const h of headers) {
    addDesc(descriptorFromLabel(h.away, h.sport, h.eventId ? [h.eventId] : []));
    addDesc(descriptorFromLabel(h.home, h.sport, h.eventId ? [h.eventId] : []));
  }
  for (const inj of injuries) {
    if (inj.teamEntry) {
      addDesc(descriptorFromEntry(inj.teamEntry, inj.eventId ? [inj.eventId] : []));
    } else {
      addDesc(descriptorFromLabel(inj.teamLabel, inj.sport, inj.eventId ? [inj.eventId] : []));
    }
  }

  // Exclude shared single-word tokens across ALL descriptors (e.g. "panthers" shared by Pittsburgh Panthers & Florida Panthers,
  // or "pittsburgh" shared by Pittsburgh Panthers & Pittsburgh Penguins, or "owls" shared by Rice Owls & Temple Owls).
  const descriptors = Array.from(map.values());
  if (descriptors.length > 1) {
    const tokenCounts = new Map<string, number>();
    for (const d of descriptors) {
      const singleTokens = new Set(
        d.nameAliases.filter(a => !a.includes(' ') && a.length >= 3)
      );
      for (const tok of singleTokens) {
        tokenCounts.set(tok, (tokenCounts.get(tok) || 0) + 1);
      }
    }
    for (const d of descriptors) {
      const fullLower = d.key.startsWith('raw:') ? d.key.slice(4) : d.label.replace(/\s*\([^)]*\)\s*$/, '').toLowerCase();
      d.nameAliases = d.nameAliases.filter(a => a === fullLower || a.includes(' ') || (tokenCounts.get(a) || 0) < 2);
      d.allAliases = Array.from(new Set([...d.nameAliases, ...(d.abbr ? [d.abbr.toLowerCase()] : [])]));
    }
  }

  if (map.size === 0 && hasSportsSignal) {
    for (const entry of ESPN_TEAMS) {
      addDesc(descriptorFromEntry(entry));
    }
    return Array.from(map.values());
  }
  return descriptors;
}

interface TeamMentionMatch {
  team: TeamDescriptor;
  start: number;
  end: number;
}

export function findTeamMentionsInText(text: string, candidates: TeamDescriptor[]): TeamMentionMatch[] {
  const mentions: TeamMentionMatch[] = [];
  for (const team of candidates) {
    for (const alias of team.nameAliases) {
      if (alias.length < 3) continue;
      const rx = new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(alias)}(?![a-zA-Z0-9])`, 'gi');
      let m: RegExpExecArray | null;
      while ((m = rx.exec(text)) !== null) {
        mentions.push({ team, start: m.index, end: m.index + m[0].length });
      }
    }
    for (const abbr of team.abbrAliases) {
      const rx = new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(abbr)}(?![a-zA-Z0-9])`, 'g');
      let m: RegExpExecArray | null;
      while ((m = rx.exec(text)) !== null) {
        mentions.push({ team, start: m.index, end: m.index + m[0].length });
      }
    }
  }
  return mentions;
}

export function collectSuccessfulInjuryCoverage(successfulEvidence: string | undefined, candidates: TeamDescriptor[]): {
  coveredEventIds: Set<string>;
  coveredTeamKeys: Set<string>;
  hasGlobalCoverage: boolean;
} {
  const coveredEventIds = new Set<string>();
  const coveredTeamKeys = new Set<string>();
  let hasGlobalCoverage = false;
  if (!successfulEvidence) {
    return { coveredEventIds, coveredTeamKeys, hasGlobalCoverage };
  }

  let currentEventId: string | undefined;
  let injuryBlockEventId: string | undefined;
  const lineUnavailable = (text: string): boolean => {
    // A line that carries real injury statuses is usable coverage, even if the same line
    // is prefixed with an explicit unknown/unavailable marker or health balance note.
    if (/\b(?:OUT|DOUBTFUL|QUESTIONABLE|PROBABLE|IR|INJURED\s+RESERVE|SUSPENDED)\b/i.test(text)) return false;
    return isInjuryUnknownOrUnavailable(text) || isMissingInjurySummary(text);
  };
  const lines = successfulEvidence.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const evMatch =
      line.match(/^EVENT\s+([a-z0-9-]+)/i) ||
      line.match(/^([a-z]{2,5}-\d+):/i);
    if (evMatch) {
      currentEventId = rxGroup(evMatch, 1).trim();
      injuryBlockEventId = undefined;
    }
    if (/^event_id=/i.test(line)) {
      injuryBlockEventId = undefined;
    }

    const bracketInjuryMatch = line.match(/\[INJURY(?:\s*&\s*ROSTER\s*DELTA)?:\s*([a-z0-9-]+)[^\]]*\]/i);
    if (bracketInjuryMatch) {
      const eventId = rxGroup(bracketInjuryMatch, 1).trim();
      const rest = line.replace(bracketInjuryMatch[0], '').trim();
      if (rest) {
        if (!lineUnavailable(rest)) {
          coveredEventIds.add(eventId);
          for (const hit of findTeamMentionsInText(rest, candidates)) {
            coveredTeamKeys.add(hit.team.key);
          }
        }
        injuryBlockEventId = undefined;
      } else {
        injuryBlockEventId = eventId;
      }
      continue;
    }

    if (/^(?:INJ:|Injuries:|-\s*\*\*Injury\s*\/\s*Roster\s*Delta\*\*:|\[INJURY\b)/i.test(line)) {
      const body = line.replace(/^(?:INJ:|Injuries:|-\s*\*\*Injury\s*\/\s*Roster\s*Delta\*\*:|\[INJURY[^\]]*\])\s*/i, '').trim();
      // Unknown/unavailable/empty injury reads are NOT successful coverage.
      if (lineUnavailable(body)) continue;
      if (currentEventId) {
        coveredEventIds.add(currentEventId);
      } else {
        hasGlobalCoverage = true;
      }
      for (const hit of findTeamMentionsInText(line, candidates)) {
        coveredTeamKeys.add(hit.team.key);
      }
      continue;
    }

    if (injuryBlockEventId && !/^===/.test(line)) {
      if (lineUnavailable(line)) continue;
      coveredEventIds.add(injuryBlockEventId);
      for (const hit of findTeamMentionsInText(line, candidates)) {
        coveredTeamKeys.add(hit.team.key);
      }
    }
  }

  return { coveredEventIds, coveredTeamKeys, hasGlobalCoverage };
}

function teamHasInjuryCoverage(
  team: TeamDescriptor,
  headers: GameHeader[],
  coverage: { coveredEventIds: Set<string>; coveredTeamKeys: Set<string>; hasGlobalCoverage: boolean }
): boolean {
  if (coverage.coveredTeamKeys.has(team.key)) return true;
  if (team.eventIds.some(id => coverage.coveredEventIds.has(id))) return true;
  if (coverage.hasGlobalCoverage && headers.length <= 1) return true;
  return false;
}

function getOutInjuriesForTeam(team: TeamDescriptor, outInjuries: AuthoritativeInjury[]): AuthoritativeInjury[] {
  return outInjuries.filter(inj => {
    // Strictly scope by eventId when both team and injury carry one
    if (team.eventIds.length > 0 && inj.eventId && !team.eventIds.includes(inj.eventId)) {
      return false;
    }
    // Strictly scope by sport when both team and injury carry one
    if (team.sport && inj.sport) {
      const normTeamSport = normalizeSportHint(team.sport) || (isExplicitNonProSportHint(team.sport) ? 'nonpro' : undefined);
      if (normTeamSport && normTeamSport !== inj.sport) {
        return false;
      }
    }
    if (inj.teamEntry) {
      if (`${inj.teamEntry.sport}:${inj.teamEntry.abbr}`.toLowerCase() === team.key) {
        return true;
      }
      // Never bleed pro ESPN team injuries into a raw/non-pro team descriptor by bare abbr or shared token
      if (team.key.startsWith('raw:')) {
        return false;
      }
    }
    if (team.abbr && inj.teamEntry?.abbr.toUpperCase() === team.abbr.toUpperCase() && !team.key.startsWith('raw:')) {
      return true;
    }
    return inj.teamAliases.some(a => team.allAliases.includes(a));
  });
}

export function findHealthViolationInClause(
  clause: string,
  candidates: TeamDescriptor[],
  outInjuries: AuthoritativeInjury[],
  headers: GameHeader[],
  coverage: { coveredEventIds: Set<string>; coveredTeamKeys: Set<string>; hasGlobalCoverage: boolean },
  selectedSideHint?: string
): { flag: 'contradicted_health_claim' | 'ungrounded_health_claim'; reason: string; claimText: string } | null {
  const norm = normalizeText(clause);
  const subClauses = norm
    .split(/(?<=[.!?])\s+|\n+|;\s+|\s+--\s+|,\s*(?=(?:while|whereas|but|although|though|yet)\b)|\s+(?=(?:while|whereas|but|although|though)\b)/i)
    .map(s => s.trim())
    .filter(Boolean);

  for (const sub of subClauses) {
    POSITIVE_HEALTH_CLAIM_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = POSITIVE_HEALTH_CLAIM_REGEX.exec(sub)) !== null) {
      const matchIdx = m.index;
      const matchEnd = matchIdx + m[0].length;
      const prefix = sub.slice(Math.max(0, matchIdx - 45), matchIdx);
      if (NEGATED_OR_POLICY_HEALTH_PREFIX_REGEX.test(prefix)) {
        continue;
      }

      const mentions = findTeamMentionsInText(sub, candidates);
      let targetTeams: TeamDescriptor[] = [];

      if (/\bboth\s+teams\b|\bboth\s+sides\b|\beither\s+team\b/i.test(sub)) {
        const uniq = new Map<string, TeamDescriptor>();
        for (const hit of mentions) uniq.set(hit.team.key, hit.team);
        if (uniq.size === 0 && headers.length === 1) {
          for (const td of candidates) {
            if (td.eventIds.includes(headers[0]?.eventId ?? '')) uniq.set(td.key, td);
          }
        }
        targetTeams = Array.from(uniq.values());
      } else if (mentions.length > 0) {
        let best: TeamMentionMatch | null = null;
        let bestScore = Infinity;
        for (const hit of mentions) {
          let score: number;
          if (hit.end <= matchIdx) {
            score = matchIdx - hit.end;
          } else {
            const between = sub.slice(matchEnd, hit.start);
            const isDirectPrep = /^\s*(?:for|on|at|with)\s+(?:the\s+)?$/i.test(between);
            score = (hit.start - matchEnd) + (isDirectPrep ? 0 : 40);
          }
          if (score < bestScore) {
            bestScore = score;
            best = hit;
          }
        }
        if (best) targetTeams = [best.team];
      } else if (selectedSideHint) {
        const sideMentions = findTeamMentionsInText(selectedSideHint, candidates);
        const [onlySideMention] = sideMentions;
        if (onlySideMention) {
          targetTeams = [onlySideMention.team];
        }
      }

      if (targetTeams.length === 0) continue;

      for (const team of targetTeams) {
        const teamOuts = getOutInjuriesForTeam(team, outInjuries);
        if (teamOuts.length > 0) {
          const players = teamOuts.slice(0, 3).map(o => o.playerName).join(', ');
          const phrase = m[0].trim();
          return {
            flag: 'contradicted_health_claim',
            reason: `Contradicted health claim ("${phrase}") for ${team.label}: ${players} ${teamOuts.length === 1 ? 'is' : 'are'} OUT.`,
            claimText: phrase
          };
        }
        if (!teamHasInjuryCoverage(team, headers, coverage)) {
          const phrase = m[0].trim();
          return {
            flag: 'ungrounded_health_claim',
            reason: `Ungrounded health claim ("${phrase}") for ${team.label}: no successful injury tool result covers this team.`,
            claimText: phrase
          };
        }
      }
    }
  }

  return null;
}
