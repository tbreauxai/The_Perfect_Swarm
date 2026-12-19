/**
 * Vetoed-leg and vetoed-claim extraction, merging and pick matching.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import type { GameHeader } from '../../context/gameHeaders.ts';
import { isProposerRowLockFeedback, stripAllowedProposerRowsDirective } from '../marketRowBinding.ts';
import type { RowOptionEntry } from '../marketRowBinding.ts';

import { escapeRegex, normalizeText, rxGroup } from './groundingRules.ts';
import type { TeamDescriptor, VetoedLegTarget } from './groundingRules.ts';
import { buildTeamDescriptors, findTeamMentionsInText } from './teamDescriptors.ts';
import { addPickSourceAliases, buildPickIdentifierInfo } from './pickIdentity.ts';

const LEG_VETO_SIGNAL_REGEX =
  /\b(?:veto(?:ed|ing)?(?:\s+leg)?|reject(?:ed|ing)?(?:\s+leg)?|remov(?:ed|e)(?:\s+leg)?|drop(?:ped)?(?:\s+leg)?|disqualif(?:ied|y)|exclud(?:ed|e)|do\s+not\s+(?:bet|play|back|pick|recommend)|cannot\s+(?:bet|play|back|pick|recommend)|must\s+be\s+removed|fatal\s+injury|critical\s+roster\s+scratch|injury\s+misattribution|contra_steam_misread|sharp_contra_steam|symmetric_injury_misread|model_signal_misread|contra-?steam|symmetric-?injury|missing_(?:moneyline|spread|total)_coverage|missing\s+(?:moneyline|spread|total)\s+coverage|ungrounded|contradicted)\b/i;

const EXPLICIT_LEG_REF_IN_CLAUSE_REGEX =
  /\b(?:leg|pick|side|parlay|must\s+be\s+removed|vetoed\s+leg|R\d+|ML|moneyline|puckline|over\s+\d|under\s+\d)\b|[+-]\d+(?:\.5|\.0)\b/i;

const PURE_APPROVAL_CLAUSE_REGEX =
  /\b(?:verified|approved|passed|valid|clean)\b/i;

export const SINGLE_BET_REC_REGEX =
  /\b(?:single\s+(?:bet|play|wager|unit|leg|ticket)|as\s+a\s+single|standalone\s+(?:bet|play|wager|pick|single)|straight\s+(?:bet|play|wager)|recommended\s+single)\b/i;

export const NEGATED_SINGLE_BET_REGEX =
  /\b(?:do\s+not|don't|never|avoid|skip|pass\s+on|no|not\s+(?:recommend(?:ed)?|play|bet|back|take|rewrite))\b[^.;]{0,45}\b(?:single\s+(?:bet|play|wager)|as\s+a\s+single|standalone|straight\s+(?:bet|play)|recommended\s+single)\b|\b(?:single\s+(?:bet|play|wager)|standalone\s+(?:bet|play))\b[^.;]{0,25}\b(?:not\s+recommended|avoided|rejected|removed|off\s+the\s+card)\b/i;

const INLINE_VETO_REF_REGEX =
  /\b(?:vetoed|rejected|dropped|removed|disqualified|excluded)\s+(?:leg|pick|side|parlay\s+leg)?\b/i;

export const EXPLICIT_VETO_PRONOUN_REGEX =
  /\b(?:the|that)\s+(?:vetoed|dropped|rejected|removed)\s+leg\b/i;

export const VETO_PRONOUN_REF_REGEX =
  /\b(?:it|that\s+leg|same\s+leg)\b/i;

export function resolveRowTeamDescriptor(
  rowEntry: RowOptionEntry,
  candidates: TeamDescriptor[]
): TeamDescriptor | undefined {
  const rowText = rowEntry.text;
  const rowEventId = rowEntry.eventId;
  const scoped = rowEventId
    ? candidates.filter(c => c.eventIds.length === 0 || c.eventIds.includes(rowEventId))
    : candidates;
  const hits = findTeamMentionsInText(rowText, scoped.length > 0 ? scoped : candidates);
  const [firstHit] = hits;
  if (firstHit) return firstHit.team;
  return undefined;
}

export function mergeVetoedLegTargets(...lists: Array<VetoedLegTarget[] | undefined>): VetoedLegTarget[] {
  const merged: VetoedLegTarget[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item) continue;
      const rowKey = item.rowId ? `row:${item.rowId.toUpperCase()}` : undefined;
      const teamKey = item.teamLabel ? `team:${item.teamLabel.toLowerCase()}` : (item.teamAliases?.[0] ? `alias:${item.teamAliases[0].toLowerCase()}` : undefined);
      const evKey = item.eventId ? `ev:${item.eventId}` : '';
      const key = rowKey || (teamKey ? `${evKey}|${teamKey}` : `raw:${item.reason.slice(0, 60)}`);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        ...(item.rowId ? { rowId: item.rowId.toUpperCase() } : {}),
        ...(item.eventId ? { eventId: item.eventId } : {}),
        ...(item.teamLabel ? { teamLabel: item.teamLabel } : {}),
        teamAliases: Array.isArray(item.teamAliases) ? Array.from(new Set(item.teamAliases)) : [],
        reason: item.reason
      });
    }
  }
  return merged;
}

export function mergeVetoedClaims(...lists: Array<string[] | undefined>): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const clean = normalizeText(raw).trim();
      if (clean.length < 3) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(clean);
    }
  }
  return merged;
}

/**
 * Extracts explicitly quoted ungrounded/contradicted/vetoed claim phrases from Critic veto feedback lines.
 */
export function extractQuotedVetoedClaims(vetoTexts: string[]): string[] {
  if (!Array.isArray(vetoTexts) || vetoTexts.length === 0) return [];
  const claims: string[] = [];
  for (const raw of vetoTexts) {
    if (!raw || typeof raw !== 'string') continue;
    const norm = normalizeText(raw);
    const rx =
      /(?:Ungrounded\s+(?:record\/form|form\/score|score|health)\s+claim|Contradicted\s+health\s+claim|Vetoed\s+claim)\s*\(\s*["']([^"']{2,100})["']\s*\)/gi;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(norm)) !== null) {
      const phrase = rxGroup(m, 1).trim();
      if (!phrase) continue;
      claims.push(phrase);
      const threePartRecord = phrase.match(/\b(\d{1,3}\s*-\s*\d{1,3}\s*-\s*\d{1,3})\b/);
      if (threePartRecord) {
        claims.push(rxGroup(threePartRecord, 1).replace(/\s+/g, ''));
      }
    }
  }
  return mergeVetoedClaims(claims);
}

/**
 * Extracts vetoed leg targets (row IDs and team aliases) from Critic veto messages.
 */
export function extractVetoedLegTargets(
  vetoTexts: string[],
  headers: GameHeader[],
  rowMap: Map<string, RowOptionEntry>,
  candidates?: TeamDescriptor[]
): VetoedLegTarget[] {
  if (!Array.isArray(vetoTexts) || vetoTexts.length === 0) return [];
  const teamPool = candidates || buildTeamDescriptors(headers, [], true);
  const targets: VetoedLegTarget[] = [];
  const seenKeys = new Set<string>();

  for (const rawVeto of vetoTexts) {
    if (!rawVeto || typeof rawVeto !== 'string') continue;
    const strippedVeto = stripAllowedProposerRowsDirective(rawVeto);
    if (!strippedVeto) continue;
    const clauses = normalizeText(strippedVeto).split(
      /(?<=[.!?])\s+|\n+|;\s+|,\s*(?=(?:while|whereas|but)\b)/i
    );
    for (const clause of clauses) {
      const trimmed = clause.trim();
      if (!trimmed) continue;
      if (isProposerRowLockFeedback(trimmed)) continue;
      if (/\b(?:row|spread)\s+side\s+mismatch\b|\b(?:row|spread)_side_mismatch\b|\b(?:spread(?:\s+value|\s+sign)?|venue|role)\s+mismatch\b/i.test(trimmed)) continue;
      if (/^Veto\s*\(PULL BEFORE PASS\):/i.test(trimmed) && !/\bmust\s+be\s+removed\b/i.test(trimmed)) {
        continue;
      }
      if (/^Veto\s*\((?:GROUNDING|INJURY ATTRIBUTION RULE)\):/i.test(trimmed) && !EXPLICIT_LEG_REF_IN_CLAUSE_REGEX.test(trimmed)) {
        continue;
      }
      if (!LEG_VETO_SIGNAL_REGEX.test(trimmed)) continue;
      if (PURE_APPROVAL_CLAUSE_REGEX.test(trimmed) && !/\b(?:veto|reject|remove|drop|fatal|missing|ungrounded|contradicted)\b/i.test(trimmed)) {
        continue;
      }

      const rowMatches = trimmed.match(/\bR\d+\b/gi) || [];
      const rowIds = Array.from(new Set(rowMatches.map(r => r.toUpperCase())));
      if (rowIds.length > 0) {
        for (const rowId of rowIds) {
          const rowEntry = rowMap.get(rowId);
          const team = rowEntry ? resolveRowTeamDescriptor(rowEntry, teamPool) : undefined;
          const key = `row:${rowId}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          targets.push({
            rowId,
            eventId: rowEntry?.eventId,
            teamLabel: team?.label,
            teamAliases: team ? team.allAliases : [],
            reason: trimmed.slice(0, 140)
          });
        }
        continue;
      }

      // No row ID: ignore trailing opponent after ", not <Opp>" / "vs <Opp>" / "@ <Opp>"
      const primarySpan = trimmed.split(/,\s*not\s+|\binstead\s+of\b|\b(?:vs\.?|versus|@|against)\b/i)[0] || trimmed;
      const mentions = findTeamMentionsInText(primarySpan, teamPool);
      const uniqueTeams = new Map<string, TeamDescriptor>();
      for (const m of mentions) uniqueTeams.set(m.team.key, m.team);
      for (const team of uniqueTeams.values()) {
        const key = `team:${team.key}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        targets.push({
          eventId: team.eventIds[0],
          teamLabel: team.label,
          teamAliases: team.allAliases,
          reason: trimmed.slice(0, 140)
        });
      }
    }
  }

  return targets;
}

export const EXPLICIT_VETO_EXPLANATION_REGEX =
  /\b(?:was\s+vetoed|were\s+vetoed|is\s+vetoed|vetoed|ruled\s+out|rejected|remov(?:ed|ing)|drop(?:ped|ping)|exclud(?:ed|ing)|prun(?:ed|ing)|stripp(?:ed|ing)|omitt(?:ed|ing)|filter(?:ed|ing)\s+out|disqualif(?:ied|y)|off\s+the\s+card|not\s+included|no\s+longer\s+(?:included|recommended|on\s+the\s+card)|not\s+recommend(?:ed|ing)|do\s+not\s+(?:bet|play|back|pick|recommend)|cannot\s+(?:bet|play|back|pick|recommend)|must\s+be\s+removed|avoid(?:ed|ing)?|skip(?:ped|ping)?|pass(?:ed|ing)?\s+on)\b/i;

export const LEG_REC_CONTEXT_REGEX =
  /\b(?:parlay|recommend(?:ed|ing|s)?|recommended\s+bets?|play(?:ing)?|back(?:ing)?|take|taking|pick(?:ed|s|ing)?|bet(?:s|ting)?|ticket|card|leg|legs)\b/i;

export function textMatchesAliases(text: string, aliases: string[]): boolean {
  if (!text || aliases.length === 0) return false;
  const norm = normalizeText(text).toLowerCase();
  return aliases.some(alias => {
    const trimmed = alias.trim().toLowerCase();
    if (trimmed.length < 2) return false;
    const rx = new RegExp(`(?<![a-z0-9])${escapeRegex(trimmed)}(?![a-z0-9])`, 'i');
    return rx.test(norm);
  });
}

const PICK_ROW_FIELDS = ['row', 'Row', 'rowId', 'id', 'ID'] as const;
const PICK_SIDE_FIELDS = ['side', 'pick', 'selection', 'team', 'Side', 'Pick'] as const;
const PICK_EVENT_FIELDS = ['event_id', 'eventId'] as const;

function collectPickRowId(pk: any): string | undefined {
  if (!pk || typeof pk !== 'object') return undefined;
  for (const key of PICK_ROW_FIELDS) {
    const value = pk[key];
    if (typeof value !== 'string') continue;
    const match = value.match(/\b(R\d+)\b/i);
    const captured = match?.[1];
    if (captured) return captured.toUpperCase();
  }
  return undefined;
}

function collectPickSideText(pk: any): string {
  if (typeof pk === 'string') return pk.trim();
  if (!pk || typeof pk !== 'object') return '';
  return PICK_SIDE_FIELDS
    .map(key => pk[key])
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map(x => x.trim())
    .join(' ')
    .trim();
}

function collectPickEventId(
  pk: any,
  rowId: string | undefined,
  rowMap?: Map<string, RowOptionEntry>
): string | undefined {
  if (pk && typeof pk === 'object') {
    for (const key of PICK_EVENT_FIELDS) {
      const value = pk[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  if (rowId && rowMap) {
    const entry = rowMap.get(rowId);
    if (typeof entry?.eventId === 'string' && entry.eventId.trim()) return entry.eventId.trim();
  }
  return undefined;
}

export function pickMatchesVetoedTarget(
  pk: any,
  target: VetoedLegTarget,
  rowMap?: Map<string, RowOptionEntry>
): boolean {
  if (!pk || !target) return false;
  const info = buildPickIdentifierInfo(pk, rowMap);
  const sideText = collectPickSideText(pk);
  const rowId = collectPickRowId(pk) ?? info.rowId;
  const pickText = [info.rowId, info.label, sideText].filter(Boolean).join(' ').trim();

  const targetRowId = typeof target.rowId === 'string' ? target.rowId.trim() : '';
  if (targetRowId) {
    if (rowId) {
      return rowId === targetRowId.toUpperCase();
    }
    if (pickText && new RegExp(`\\b${escapeRegex(targetRowId)}\\b`, 'i').test(pickText)) {
      return true;
    }
  }

  const targetEventId = typeof target.eventId === 'string' ? target.eventId.trim() : '';
  const pkEventId = collectPickEventId(pk, rowId, rowMap);
  if (targetEventId && pkEventId && targetEventId !== pkEventId) {
    return false;
  }

  if (!pickText) return false;
  const targetAliases = Array.isArray(target.teamAliases) ? target.teamAliases : [];
  if (targetAliases.length === 0) return false;
  if (textMatchesAliases(pickText, targetAliases)) return true;

  const aliasSet = new Set(info.aliases);
  if (sideText) addPickSourceAliases(aliasSet, sideText);
  for (const alias of targetAliases) {
    const cleanAlias = String(alias || '').trim().toLowerCase();
    if (cleanAlias.length >= 2 && aliasSet.has(cleanAlias)) return true;
  }
  return false;
}
