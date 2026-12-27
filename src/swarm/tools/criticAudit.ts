import { filterPicksByCoverage, parseGameHeaders, type GameHeader } from '../context/gameHeaders.ts';
import {
  extractRowOptions,
  hydratePicksFromBoundRows,
  resolveTeamFromText,
  type RowOptionEntry
} from './marketRowBinding.ts';
import { ESPN_TEAMS, matchTeamByLabel } from './injuryAttribution.ts';
import { normalizePassIfAllLegsVetoed, pickMatchesVetoedTarget, type VetoedLegTarget } from './claimGrounding.ts';
import { normalizeFinalPickStakes } from './pickStakes.ts';
import {
  CONTRACT_VERSION,
  type VerdictV1,
  type VerdictV1Pick,
  type VerdictV1VetoedLeg
} from '../contract/wireContract.ts';

export const CRITIC_AUDIT_RULE = `CRITIC AUDIT:
- If Quant proposes picks, the Critic must audit those picks.
- "No picks to evaluate" is only valid when the picks array is empty.
- Reject a pick whose spread does not match the tool or slate row.
- Reject a pick that cites PPG, a record, or form with no successful tool result.
- Do not keep a leg the Critic did not audit.
- If the Critic does not evaluate proposed picks, the result is a pass, not a recommendation.`;

export interface ProposedPickSummary {
  key: string;
  seat?: string;
  rowId?: string;
  eventId?: string;
  sideText: string;
  teamLabel?: string;
  teamAliases: string[];
  reason?: string;
  rawPick: any;
}

export interface CriticAuditState {
  proposedLegCount: number;
  criticSkippedAudit: boolean;
  auditedLegKeys: string[];
  unauditedLegs: VetoedLegTarget[];
  auditNote?: string;
}

const NO_PICKS_TO_EVALUATE_REGEX =
  /\b(?:no\s+picks?\s+(?:to\s+(?:evaluate|audit|review|verify|check|assess|veto)|were\s+proposed|proposed|provided|submitted|found|present|available|given)|nothing\s+to\s+(?:evaluate|audit|verify)|picks?\s+array\s+is\s+empty|empty\s+picks?\s+(?:array|list)|0\s+picks?\s+(?:to\s+evaluate|proposed))\b/i;

const COLLEGE_STOP_TOKENS = new Set([
  'state', 'tech', 'university', 'college', 'north', 'south', 'east', 'west',
  'central', 'western', 'eastern', 'northern', 'southern', 'golden', 'blue',
  'red', 'green', 'black', 'white', 'crimson', 'city', 'team', 'new', 'san',
  'saint', 'santa', 'los', 'las', 'el', 'la', 'de', 'of', 'the', 'at'
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeWhitespace(value: string): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/**
 * Detects Critic outputs that claim "No picks to evaluate" (or close variants).
 * Valid ONLY when the picks array is genuinely empty.
 */
export function isNoPicksToEvaluateText(text: unknown): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  return NO_PICKS_TO_EVALUATE_REGEX.test(text);
}

/**
 * Extracts team aliases for a proposed pick label (supports both ESPN pro teams and college teams like "New Mexico Lobos").
 */
function buildPickAliases(
  sideText: string,
  rowEntry?: RowOptionEntry,
  header?: GameHeader
): { teamLabel?: string; teamAliases: string[] } {
  const aliases = new Set<string>();
  const contextTeams = [
    rowEntry?.away,
    rowEntry?.home,
    header?.away,
    header?.home
  ].filter((t): t is string => Boolean(t && t.trim()));

  const resolved = resolveTeamFromText(sideText || rowEntry?.text || '', rowEntry?.sport || header?.sport, contextTeams);
  let teamLabel = resolved?.name;

  const addTeamLabel = (raw?: string, sportHint?: string) => {
    const clean = normalizeWhitespace(raw || '');
    if (!clean || /^(away|home|unknown|tbd)$/i.test(clean)) return;
    const lower = clean.toLowerCase();
    aliases.add(lower);
    const entry = matchTeamByLabel(clean, sportHint);
    if (entry) {
      teamLabel = teamLabel || entry.name;
      aliases.add(entry.name.toLowerCase());
      aliases.add(entry.nickname.toLowerCase());
      if (entry.city.length >= 4) aliases.add(entry.city.toLowerCase());
      if (entry.abbr.length >= 2) aliases.add(entry.abbr.toLowerCase());
      for (const a of entry.aliases) {
        if (a.length >= 3) aliases.add(a.toLowerCase());
      }
      return;
    }

    // College / non-ESPN team aliases: full name, leading school phrase, and trailing mascot token
    const words = lower.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      const mascot = words[words.length - 1];
      if (mascot && mascot.length >= 4 && !COLLEGE_STOP_TOKENS.has(mascot)) {
        aliases.add(mascot);
      }
      const schoolPhrase = words.slice(0, words.length - 1).join(' ');
      if (schoolPhrase.length >= 4 && !COLLEGE_STOP_TOKENS.has(schoolPhrase)) {
        aliases.add(schoolPhrase);
      }
    }
    for (const w of words) {
      if (w.length >= 5 && !COLLEGE_STOP_TOKENS.has(w)) {
        aliases.add(w);
      }
    }
  };

  if (resolved) {
    const matchedEntry = ESPN_TEAMS.find(t => `${t.sport}:${t.abbr}` === resolved.canonical || t.name === resolved.name);
    if (matchedEntry) {
      addTeamLabel(matchedEntry.name, matchedEntry.sport);
    } else {
      addTeamLabel(resolved.name, rowEntry?.sport || header?.sport);
    }
  } else {
    // Try matching side text directly against context team names or tokens
    const sideClean = sideText
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[+-]\d+(?:\.\d+)?/g, ' ')
      .replace(/\b(?:ml|moneyline|spread|over|under|total|r\d+)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (sideClean.length >= 3) {
      addTeamLabel(sideClean, rowEntry?.sport || header?.sport);
    }
  }

  // Also add full team aliases from matching header side if resolved matches one side
  if (header && teamLabel) {
    const tlLower = teamLabel.toLowerCase();
    for (const sideTeam of [header.away, header.home]) {
      const stLower = String(sideTeam || '').toLowerCase();
      if (stLower && (stLower === tlLower || stLower.includes(tlLower) || tlLower.includes(stLower))) {
        addTeamLabel(sideTeam, header.sport);
      }
    }
  }

  return {
    ...(teamLabel ? { teamLabel } : {}),
    teamAliases: Array.from(aliases).filter(a => a.length >= 2)
  };
}

/**
 * Extracts normalized proposed pick summaries from a single proposal object or an array of proposer reports.
 */
export function extractProposedPickSummaries(
  proposalOrReports: unknown,
  headersInput?: GameHeader[],
  boardSource?: unknown
): ProposedPickSummary[] {
  const headers = headersInput && headersInput.length > 0
    ? headersInput
    : (boardSource ? parseGameHeaders(boardSource) : []);
  const rowMap = extractRowOptions(boardSource ? [boardSource] : [], headers);
  const headerById = new Map<string, GameHeader>(headers.map(h => [h.eventId, h]));

  const reports: any[] = Array.isArray(proposalOrReports)
    ? proposalOrReports
    : (proposalOrReports && typeof proposalOrReports === 'object' ? [proposalOrReports] : []);

  const summaries: ProposedPickSummary[] = [];
  const seenKeys = new Set<string>();

  const pushLeg = (rawPick: any, seatLabel?: string) => {
    if (!rawPick) return;
    let rowId: string | undefined;
    let eventId: string | undefined;
    let sideText = '';
    let reason = '';

    if (typeof rawPick === 'string') {
      sideText = normalizeWhitespace(rawPick);
      const rm = sideText.match(/\b(R\d+)\b/i);
      const group = rm?.[1];
      if (group) rowId = group.toUpperCase();
    } else if (typeof rawPick === 'object') {
      const rawRow = rawPick.row || rawPick.id;
      if (typeof rawRow === 'string' && /^R\d+$/i.test(rawRow.trim())) {
        rowId = rawRow.trim().toUpperCase();
      }
      const rawEv = rawPick.event_id || rawPick.eventId || rawPick.game_id;
      if (typeof rawEv === 'string' && rawEv.trim() && rawEv.trim() !== 'unknown-game') {
        eventId = rawEv.trim();
      }
      sideText = normalizeWhitespace(
        [rawPick.side, rawPick.pick, rawPick.selection, rawPick.team, rawPick.market]
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .join(' ')
      );
      if (!rowId && sideText) {
        const rm = sideText.match(/\b(R\d+)\b/i);
        const group = rm?.[1];
        if (group) rowId = group.toUpperCase();
      }
      reason = normalizeWhitespace(
        typeof rawPick.reason === 'string'
          ? rawPick.reason
          : (typeof rawPick.rationale === 'string'
              ? rawPick.rationale
              : (Array.isArray(rawPick.reasons) ? rawPick.reasons.join('; ') : ''))
      );
    }

    if (!sideText && !rowId) return;

    const rowEntry = rowId ? rowMap.get(rowId) : undefined;
    if (!eventId && rowEntry?.eventId) {
      eventId = rowEntry.eventId;
    }

    // Resolve eventId from header team match if still missing
    if (!eventId && sideText && headers.length > 0) {
      for (const h of headers) {
        const resolved = resolveTeamFromText(sideText, h.sport, [h.away, h.home]);
        if (resolved) {
          const awayR = resolveTeamFromText(h.away, h.sport, [h.away, h.home]);
          const homeR = resolveTeamFromText(h.home, h.sport, [h.away, h.home]);
          if (
            (awayR && awayR.canonical === resolved.canonical) ||
            (homeR && homeR.canonical === resolved.canonical)
          ) {
            eventId = h.eventId;
            break;
          }
        }
      }
    }

    const header = eventId ? headerById.get(eventId) : undefined;
    const { teamLabel, teamAliases } = buildPickAliases(sideText, rowEntry, header);

    const key = [
      rowId || '',
      eventId || '',
      (teamLabel || sideText).toLowerCase().replace(/\s+/g, ' ')
    ].join('|');

    if (seenKeys.has(key)) return;
    seenKeys.add(key);

    summaries.push({
      key,
      ...(seatLabel ? { seat: seatLabel } : {}),
      ...(rowId ? { rowId } : {}),
      ...(eventId ? { eventId } : {}),
      sideText: sideText || rowEntry?.text || rowId || 'proposed pick',
      ...(teamLabel ? { teamLabel } : {}),
      teamAliases,
      ...(reason ? { reason } : {}),
      rawPick
    });
  };

  for (const rep of reports) {
    if (!rep || typeof rep !== 'object') continue;
    const seatLabel = typeof rep.role === 'string' ? rep.role : (typeof rep.seat === 'string' ? rep.seat : undefined);
    if (Array.isArray(rep.picks)) {
      for (const pk of rep.picks) pushLeg(pk, seatLabel);
    }
    if (rep.scorecard && typeof rep.scorecard === 'object') {
      if (Array.isArray(rep.scorecard.picks)) {
        for (const pk of rep.scorecard.picks) pushLeg(pk, seatLabel);
      } else if (rep.scorecard.pick) {
        pushLeg(
          {
            row: rep.scorecard.row,
            event_id: rep.scorecard.event_id,
            pick: rep.scorecard.pick,
            reason: rep.scorecard.summary || rep.scorecard.reason
          },
          seatLabel
        );
      }
    }
    if (Array.isArray(rep.scorecards)) {
      for (const sc of rep.scorecards) {
        if (!sc || typeof sc !== 'object') continue;
        if (Array.isArray(sc.picks)) {
          for (const pk of sc.picks) pushLeg(pk, seatLabel);
        } else if (sc.pick) {
          pushLeg(
            {
              row: sc.row,
              event_id: sc.event_id,
              pick: sc.pick,
              reason: sc.summary || sc.reason
            },
            seatLabel
          );
        }
      }
    }
  }

  return summaries;
}

/**
 * Formats proposed picks into a compact explicit list for Critic audit prompts and re-prompts.
 */
export function formatProposedLegsForPrompt(legs: ProposedPickSummary[], maxChars: number = 900): string {
  if (!legs || legs.length === 0) return '';
  const lines = legs.map((leg, i) => {
    const parts = [
      `${i + 1}.`,
      leg.seat ? `[${leg.seat}]` : '',
      leg.rowId || '',
      leg.eventId ? `(${leg.eventId})` : '',
      leg.sideText,
      leg.reason ? `— ${leg.reason.slice(0, 140)}` : ''
    ].filter(Boolean);
    return parts.join(' ');
  });
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…` : text;
}

/**
 * Builds a corrective re-prompt when the Critic outputs "No picks to evaluate" despite non-empty picks.
 */
export function buildCriticAuditReprompt(
  legs: ProposedPickSummary[],
  mode: 'stage2' | 'lifecycle'
): string {
  const listText = formatProposedLegsForPrompt(legs, 700);
  const schemaReminder = mode === 'stage2'
    ? 'Do not call any tools or emit tool/search arguments. Reply ONLY with valid JSON: {"pass": boolean, "verdict": string, "flags": string[]}.'
    : 'Do not call any tools or emit tool/search arguments. Reply ONLY with valid JSON: {"pass": boolean, "feedback": string}.';

  return `CORRECTION — CRITIC AUDIT REQUIRED:
You answered "No picks to evaluate", which is INVALID because ${legs.length} pick(s) WERE proposed.
"No picks to evaluate" is only valid when the picks array is empty.

Proposed Picks To Audit (${legs.length}):
${listText}

${CRITIC_AUDIT_RULE}

Audit EVERY proposed leg above against the tool evidence and Game Slate rows:
- Reject any leg whose spread sign or number does not match the tool snapshot or slate row.
- Reject any leg citing PPG, a record, or form without a successful tool result.
- Confirm which leg(s) pass and which leg(s) fail, naming each leg explicitly.
${schemaReminder}`;
}

/**
 * Converts a ProposedPickSummary into a VetoedLegTarget (used to strip unaudited legs).
 */
export function proposedLegToUnauditedTarget(leg: ProposedPickSummary, reason: string): VetoedLegTarget {
  return {
    ...(leg.rowId ? { rowId: leg.rowId } : {}),
    ...(leg.eventId ? { eventId: leg.eventId } : {}),
    ...(leg.teamLabel ? { teamLabel: leg.teamLabel } : { teamLabel: leg.sideText }),
    teamAliases: Array.from(
      new Set([
        ...leg.teamAliases,
        leg.sideText.toLowerCase()
      ].filter(Boolean))
    ),
    reason: reason.slice(0, 140)
  };
}

/**
 * Checks whether a Critic response text references a specific proposed leg by rowId, eventId, team alias, or side text.
 */
export function criticTextMentionsLeg(text: string, leg: ProposedPickSummary): boolean {
  if (!text || !text.trim()) return false;
  if (leg.rowId && new RegExp(`\\b${escapeRegex(leg.rowId)}\\b`, 'i').test(text)) {
    return true;
  }
  if (leg.eventId && text.includes(leg.eventId)) {
    return true;
  }
  for (const alias of leg.teamAliases) {
    if (alias.length >= 3 && new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(alias)}(?![a-zA-Z0-9])`, 'i').test(text)) {
      return true;
    }
  }
  const cleanSide = leg.sideText
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[+-]\d+(?:\.\d+)?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanSide.length >= 4 && new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(cleanSide)}(?![a-zA-Z0-9])`, 'i').test(text)) {
    return true;
  }
  return false;
}

/**
 * Evaluates whether the Critic actually audited the proposed picks.
 *
 * Rules:
 * - If proposedLegs is empty, no picks needed auditing (criticSkippedAudit: false).
 * - If Critic text says "No picks to evaluate" (or parse failed / empty), Critic did NOT audit the picks
 *   -> criticSkippedAudit: true, ALL proposed legs are marked unaudited.
 * - Otherwise, if the Critic gave a substantive audit verdict (evaluating the picks, confirming or vetoing legs),
 *   every proposed leg is considered audited.
 */
export function evaluateCriticAuditCoverage(params: {
  proposedLegs: ProposedPickSummary[];
  criticResponseText: string;
  criticParseFailed?: boolean;
  criticPass?: boolean;
  deterministicVetoedLegs?: VetoedLegTarget[];
}): CriticAuditState {
  const { proposedLegs, criticResponseText, criticParseFailed } = params;
  if (!proposedLegs || proposedLegs.length === 0) {
    return {
      proposedLegCount: 0,
      criticSkippedAudit: false,
      auditedLegKeys: [],
      unauditedLegs: []
    };
  }

  const trimmed = normalizeWhitespace(criticResponseText);
  const claimedNoPicks = isNoPicksToEvaluateText(trimmed);
  const isUnparsed = Boolean(criticParseFailed);

  if (claimedNoPicks || isUnparsed) {
    const reason = claimedNoPicks
      ? 'Critic skipped auditing the proposed picks despite non-empty picks.'
      : 'Critic did not return a valid audit verdict for the proposed picks.';
    return {
      proposedLegCount: proposedLegs.length,
      criticSkippedAudit: true,
      auditedLegKeys: [],
      unauditedLegs: proposedLegs.map(leg => proposedLegToUnauditedTarget(leg, reason)),
      auditNote: reason
    };
  }

  return {
    proposedLegCount: proposedLegs.length,
    criticSkippedAudit: false,
    auditedLegKeys: proposedLegs.map(l => l.key),
    unauditedLegs: []
  };
}

/**
 * Checks whether a pick matches any entry in an audited leg list or unaudited leg list.
 */
function pickMatchesTarget(pk: any, target: VetoedLegTarget): boolean {
  if (!pk) return false;
  const sideText = typeof pk === 'string'
    ? pk
    : [pk.row, pk.id, pk.event_id, pk.eventId, pk.game_id, pk.game, pk.match, pk.side, pk.pick, pk.selection, pk.team, pk.reason]
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .join(' ');
  const lower = sideText.toLowerCase();

  if (target.rowId && new RegExp(`\\b${escapeRegex(target.rowId)}\\b`, 'i').test(sideText)) {
    return true;
  }
  if (target.eventId && sideText.includes(target.eventId)) {
    return true;
  }
  if (target.teamLabel && target.teamLabel.length >= 3 && new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(target.teamLabel.toLowerCase())}(?![a-zA-Z0-9])`, 'i').test(lower)) {
    return true;
  }
  for (const alias of target.teamAliases || []) {
    if (alias.length >= 3 && new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(alias.toLowerCase())}(?![a-zA-Z0-9])`, 'i').test(lower)) {
      return true;
    }
  }
  return false;
}

/**
 * Scrubs any stray "No picks to evaluate" sentence/phrase from final output text when picks were proposed.
 */
export function scrubNoPicksToEvaluateText<T extends Record<string, any>>(target: T): T {
  if (!target || typeof target !== 'object') return target;
  const cleanText = (txt: string): string => {
    if (!isNoPicksToEvaluateText(txt)) return txt;
    const clauses = txt.split(/(?<=[.!?\n;])\s+/).filter(Boolean);
    const kept = clauses.filter(c => !isNoPicksToEvaluateText(c));
    return kept.join(' ').trim();
  };

  for (const k of ['summary', 'analysis', 'reason', 'rationale', 'verdict', 'feedback']) {
    if (typeof (target as any)[k] === 'string' && isNoPicksToEvaluateText((target as any)[k])) {
      (target as any)[k] = cleanText((target as any)[k]);
    }
  }
  if (Array.isArray((target as any).insights)) {
    (target as any).insights = (target as any).insights
      .map((x: any) => (typeof x === 'string' ? cleanText(x) : x))
      .filter((x: any) => typeof x !== 'string' || x.trim().length > 0);
  }
  return target;
}

/**
 * Enforces CRITIC AUDIT on the final synthesized output:
 * - Never keeps a leg the Critic did not audit.
 * - If the Critic did not evaluate proposed picks at all, converts the final result into a clean pass
 *   (picks: [], pass: true, status: 'no_play') rather than shipping an unaudited recommendation.
 * - Scrubs invalid "No picks to evaluate" strings whenever picks were proposed.
 */
export function enforceCriticAuditOnFinalAnalysis<T extends Record<string, any>>(
  finalAnalysis: T,
  options: {
    criticAuditFailed?: boolean;
    unauditedLegs?: VetoedLegTarget[];
    hadProposedPicks?: boolean;
    auditNote?: string;
  }
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object') return finalAnalysis;

  const rep = finalAnalysis as Record<string, any>;
  const initialPickCount = Array.isArray(rep.picks) ? rep.picks.length : 0;

  if (options.hadProposedPicks || initialPickCount > 0) {
    scrubNoPicksToEvaluateText(rep);
  }

  // Case 1: Critic completely failed to evaluate proposed picks -> result MUST be a pass, not a recommendation
  if (options.criticAuditFailed) {
    rep.picks = [];
    rep.components = [];
    rep.pass = true;
    rep.criticApproved = false;
    rep.status = 'no_play';
    rep.verified = false;
    rep.ui_title = 'Pass — Unaudited Proposal';
    const passMsg = options.auditNote
      ? `Pass: ${options.auditNote} Proposed picks were not audited by the Critic and cannot be recommended.`
      : 'Pass: Proposed picks were not audited by the Critic and cannot be recommended.';
    rep.reason = passMsg;
    rep.summary = passMsg;
    rep.analysis = passMsg;
    return finalAnalysis;
  }

  // Case 2: Specific legs were left unaudited -> strip those legs, and normalize to pass if none remain
  const unaudited = Array.isArray(options.unauditedLegs) ? options.unauditedLegs : [];
  if (unaudited.length > 0 && Array.isArray(rep.picks) && rep.picks.length > 0) {
    const before = rep.picks.length;
    rep.picks = rep.picks.filter((pk: any) => !unaudited.some(u => pickMatchesTarget(pk, u)));
    if (rep.picks.length === 0 && before > 0) {
      rep.components = [];
      rep.criticApproved = false;
      normalizePassIfAllLegsVetoed(rep, before, true);
      if (!rep.reason || /vetoed/i.test(rep.reason)) {
        const msg = 'Pass: Proposed picks were not audited by the Critic and were removed.';
        rep.reason = msg;
        rep.summary = msg;
        rep.analysis = msg;
      }
    }
  }

  return finalAnalysis;
}

const SCORECARD_VETO_VERDICT_REGEX = /^(?:veto|vetoed|reject|rejected|fail|failed)$/i;
const SCORECARD_APPROVE_VERDICT_REGEX = /^(?:approve|approved|pass|passed|accept|accepted)$/i;

function isRiskCriticScorecard(sc: any): boolean {
  return Boolean(sc && typeof sc === 'object' && /critic|\brisk\b/i.test(String(sc.seat || sc.role || '')));
}

function isContradictoryManagerVetoScorecard(sc: any, picksCount: number): boolean {
  if (!isRiskCriticScorecard(sc)) return false;
  return (
    sc.criticApproved === true &&
    sc.wageringPass === false &&
    picksCount > 0 &&
    SCORECARD_VETO_VERDICT_REGEX.test(String(sc.verdict || '').trim())
  );
}

/**
 * Resolves the authoritative top-level boolean `criticApproved` flag for a final
 * compiled analysis payload, synchronized with Risk Critic's verdict and verification state.
 */
const HEALTH_ONLY_CLAIM_RX =
  /\b(?:health|injur(?:y|ies|ed)|roster|availability|out|questionable|healthy|healthier|scratches?|deplet(?:ed|ion))\b/i;
const NON_HEALTH_RATIONALE_RX =
  /\b(?:form|l5|l10|net\s*margin|margin|diff(?:erential)?|steam|model[_\s-]?signal|ev\b|expected\s+value|kelly|clv|line\s+move|ppg|goals|pace|split|splits|record|streak|matchup|h2h|edge|price|odds|undervalued|overvalued)\b/i;

export function isHealthOnlyPickReason(pk: any): boolean {
  if (!pk || typeof pk !== 'object') return false;
  const parts = [
    pk.reason,
    pk.rationale,
    pk.edge,
    pk.note,
    ...(Array.isArray(pk.reasons) ? pk.reasons : [])
  ]
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .join(' ')
    .trim();
  if (!parts) return false;
  return HEALTH_ONLY_CLAIM_RX.test(parts) && !NON_HEALTH_RATIONALE_RX.test(parts);
}

export function isNonPositiveEvSlate(picks: any[]): boolean {
  if (!Array.isArray(picks) || picks.length === 0) return false;
  return picks.every((pk) => {
    if (!pk || typeof pk !== 'object') return false;
    const evSource = typeof pk.evSource === 'string' ? pk.evSource.trim().toLowerCase() : '';
    const evVal = typeof pk.ev === 'number'
      ? pk.ev
      : (typeof pk.expectedValue === 'number' ? pk.expectedValue : undefined);
    return evSource === 'none' || (evVal !== undefined && Number.isFinite(evVal) && evVal <= 0);
  });
}

export function evaluateCriticEmptyHealthFlags(
  finalAnalysis: Record<string, any> | null | undefined
): string[] {
  if (!finalAnalysis || typeof finalAnalysis !== 'object') {
    return [];
  }
  const picks = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks : [];
  const added: string[] = [];
  if (picks.some(isHealthOnlyPickReason)) {
    added.push('health_only_reason');
  }
  if (isNonPositiveEvSlate(picks)) {
    added.push('non_positive_slate_ev');
  }
  if (added.length > 0) {
    const existing = Array.isArray(finalAnalysis.flags) ? [...finalAnalysis.flags] : [];
    for (const f of added) {
      if (!existing.includes(f)) existing.push(f);
    }
    finalAnalysis.flags = existing;
  }
  return added;
}

export function resolveFinalCriticApproved(
  finalAnalysis: Record<string, any>,
  options?: {
    criticAuditFailed?: boolean;
    criticVerdictApproved?: boolean;
    criticPass?: boolean;
    verificationSuccess?: boolean;
    verificationApproved?: boolean;
    verificationSkipped?: boolean;
    hadFullVeto?: boolean;
    hadDeterministicVetoes?: boolean;
    criticUnavailable?: boolean;
    criticStatus?: string;
    criticBlanketVeto?: boolean;
  }
): boolean {
  evaluateCriticEmptyHealthFlags(finalAnalysis);
  if (
    options?.criticUnavailable === true ||
    String(options?.criticStatus || finalAnalysis?.criticStatus || '').trim().toLowerCase() === 'unavailable' ||
    finalAnalysis?.criticUnavailable === true
  ) {
    return false;
  }
  if (
    options?.criticPass === false ||
    (finalAnalysis?.pass === false && finalAnalysis?.wageringPass !== false)
  ) {
    return false;
  }
  const verificationSkipped =
    options?.verificationSkipped === true ||
    finalAnalysis?.verificationSkipped === true ||
    finalAnalysis?.verification?.skipped === true;
  if (
    options?.criticAuditFailed === true ||
    (!verificationSkipped &&
      (finalAnalysis?.verified === false ||
        finalAnalysis?.verification?.success === false ||
        options?.verificationSuccess === false))
  ) {
    return false;
  }
  if (options?.hadFullVeto === true || options?.criticBlanketVeto === true || finalAnalysis?.criticBlanketVeto === true) {
    return false;
  }

  const survivingPicks = Array.isArray(finalAnalysis?.picks) ? finalAnalysis.picks.length : 0;

  // S1 (wf-1795711383683): Authoritative Pass 1 Risk Critic approval with zero deterministic vetoes
  // and non-empty compiled picks locks criticApproved = true even if Manager hallucinated
  // { seat: "Risk Critic", verdict: "veto" } or a Market Proposer seat dissented.
  if (
    options?.criticVerdictApproved === true &&
    options?.hadDeterministicVetoes !== true &&
    survivingPicks > 0
  ) {
    return true;
  }

  // Genuine Pass 1 Risk Critic veto sticks unless Pass 2 verification explicitly approved
  // a clean repaired proposal without deterministic vetoes covering any surviving picks.
  if (options?.criticVerdictApproved === false && options?.verificationApproved !== true) {
    return false;
  }
  if (
    options?.verificationApproved === true &&
    options?.hadDeterministicVetoes !== true &&
    survivingPicks > 0
  ) {
    return true;
  }

  if (Array.isArray(finalAnalysis?.scorecards) && finalAnalysis.scorecards.length > 0) {
    const criticCards = finalAnalysis.scorecards.filter(isRiskCriticScorecard);
    const cardsToCheck = criticCards.length > 0
      ? criticCards
      : finalAnalysis.scorecards.filter((sc: any) => sc && typeof sc === 'object' && typeof sc.verdict === 'string');

    if (cardsToCheck.length > 0) {
      const hasEffectiveVeto = cardsToCheck.some((sc: any) => {
        if (isContradictoryManagerVetoScorecard(sc, survivingPicks) && options?.hadDeterministicVetoes !== true) {
          return false;
        }
        return (
          SCORECARD_VETO_VERDICT_REGEX.test(String(sc.verdict || '').trim()) ||
          (isRiskCriticScorecard(sc) && sc.criticApproved === false) ||
          (isRiskCriticScorecard(sc) && isBlanketCriticScorecard(sc))
        );
      });
      if (hasEffectiveVeto) return false;

      const hasApprove = cardsToCheck.some(
        (sc: any) =>
          SCORECARD_APPROVE_VERDICT_REGEX.test(String(sc.verdict || '').trim()) ||
          sc.criticApproved === true
      );
      if (hasApprove) {
        if (options?.criticVerdictApproved === false && survivingPicks === 0) {
          return false;
        }
        return true;
      }
    }
  }

  if (typeof options?.criticVerdictApproved === 'boolean') {
    return options.criticVerdictApproved;
  }
  if (
    finalAnalysis?.verified === true ||
    finalAnalysis?.verification?.success === true ||
    options?.verificationSuccess === true
  ) {
    return survivingPicks > 0;
  }
  if (
    finalAnalysis?.pass === true ||
    finalAnalysis?.wageringPass === true ||
    finalAnalysis?.ui_title === 'Insufficient data' ||
    finalAnalysis?.ui_title === 'Pass — Unaudited Proposal' ||
    /\bno[\s_-]?play\b|risk critic unavailable/i.test(String(finalAnalysis?.ui_title || ''))
  ) {
    return false;
  }
  if (typeof finalAnalysis?.criticApproved === 'boolean') {
    return finalAnalysis.criticApproved === true && survivingPicks > 0;
  }
  // No explicit failure/degraded/blanket signal and no pass marker: preserve the
  // legacy no-critic hydration path (manager omitted picks; specialist picks fill in).
  return true;
}

export interface VerdictEnsembleSignal {
  ensembleProb?: number;
  side?: string | null;
  canonicalSide?: string | null;
  homeProbability?: number;
  awayProbability?: number;
  ci95?: [number, number];
  seatVotes?: Array<{
    seat: string;
    prob: number;
    weight?: number;
    side?: string | null;
    homeProbability?: number;
    awayProbability?: number;
  }>;
  proposingSeats?: string[];
  alignedPillars?: number;
}

const ensembleSignalKey = (eventId: string | null, row: string | null): string =>
  `${eventId || '*'}::${row || '*'}`;

const openUnit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1;

function applyEnsembleSignal(pick: VerdictV1Pick, signal?: VerdictEnsembleSignal): VerdictV1Pick {
  if (!signal) return pick;
  const ensembleSide = signal.side ?? signal.canonicalSide;
  if (typeof ensembleSide === 'string' && ensembleSide.trim()) {
    pick.ensembleSide = ensembleSide.trim();
  }
  if (openUnit(signal.ensembleProb)) pick.ensembleProb = signal.ensembleProb;
  const ci = signal.ci95;
  if (
    Array.isArray(ci) &&
    ci.length === 2 &&
    ci.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1) &&
    ci[0] <= ci[1]
  ) {
    pick.ci95 = [ci[0], ci[1]];
  }
  if (
    Array.isArray(signal.seatVotes) &&
    signal.seatVotes.length > 0 &&
    signal.seatVotes.every((v) => v && typeof v.seat === 'string' && openUnit(v.prob))
  ) {
    pick.seatVotes = signal.seatVotes.map((v) => ({
      seat: v.seat,
      prob: v.prob,
      ...(typeof v.weight === 'number' && Number.isFinite(v.weight) ? { weight: v.weight } : {}),
      ...(typeof v.side === 'string' && v.side.trim() ? { side: v.side.trim() } : {}),
      ...(openUnit(v.homeProbability) ? { homeProbability: v.homeProbability } : {}),
      ...(openUnit(v.awayProbability) ? { awayProbability: v.awayProbability } : {})
    }));
  }
  if (
    typeof signal.alignedPillars === 'number' &&
    Number.isInteger(signal.alignedPillars) &&
    signal.alignedPillars >= 0 &&
    signal.alignedPillars <= 4
  ) {
    pick.alignedPillars = signal.alignedPillars as 0 | 1 | 2 | 3 | 4;
  }
  if (Array.isArray(signal.proposingSeats) && signal.proposingSeats.every((s) => typeof s === 'string')) {
    pick.proposingSeats = [...new Set(signal.proposingSeats)];
  }
  return pick;
}

export interface ReconcileFinalVerdictOptions {
  criticPass1Approved?: boolean;
  criticVerdictApproved?: boolean;
  deterministicVetoes?: Array<unknown>;
  hadDeterministicVetoes?: boolean;
  hadFullVeto?: boolean;
  criticAuditFailed?: boolean;
  criticUnavailable?: boolean;
  criticStatus?: string;
  criticBlanketVeto?: boolean;
  approvedRowIds?: string[];
  approvedRows?: string[];
  /** L61: structured critic scorecard whose chosen `picks` gate critic approval. */
  criticScorecard?: any;
  verificationSuccess?: boolean;
  verificationApproved?: boolean;
  verificationSkipped?: boolean;
  verificationSkipReason?: string;
  vetoTexts?: string[];
  vetoedLegs?: VetoedLegTarget[];
  seatScorecards?: any[];
  initialPicks?: any[];
  preserveCleanSubsetPicks?: boolean;
  rowMap?: Map<string, RowOptionEntry>;
  headers?: GameHeader[];
  slateText?: string;
  /** Per-row ensemble estimates, keyed `eventId::rowId`; missing rows stay unchanged. */
  ensembleSignals?: Record<string, VerdictEnsembleSignal>;
  /** Legs proposed by analyst seats. When set, a veto may only remove a proposed leg. */
  proposedPicks?: any[];
  /** Settled per-leg outcomes from the graded feedback loop; stamps `legOutcome` on matching picks. */
  legOutcomes?: Array<Record<string, any>>;
  /** Graded loss twins for this setup. With more loss twins than win twins the thin spot must pass. */
  lossTwins?: number;
  /** Graded win twins for this setup. */
  winTwins?: number;
}

/**
 * P9b loss-twin pre-mortem: a setup that resembles graded losses more than graded wins is a
 * pass when every proposed pick carries fewer than 3 aligned pillars. Read-only: no vector writes.
 */
function enforceLossTwinGate<T extends Record<string, any>>(
  analysis: T,
  lossTwins?: number,
  winTwins?: number,
): void {
  if (!analysis || !Array.isArray((analysis as any).picks) || (analysis as any).picks.length === 0) return;
  const losses = Number(lossTwins);
  const wins = Number(winTwins);
  if (!Number.isFinite(losses) || !Number.isFinite(wins) || losses <= wins) return;

  const rep = analysis as Record<string, any>;
  const pillarCounts = rep.picks
    .map((p: any) => Number(p?.alignedPillars ?? p?.pillarCount))
    .filter((n: number) => Number.isFinite(n));
  if (pillarCounts.length === 0 || pillarCounts.some((n: number) => n >= 3)) return;

  const blockedPicks = rep.picks.length;
  rep.picks = [];
  rep.criticApproved = false;
  rep.wageringPass = true;
  rep.pass = true;
  rep.lossTwinBlock = { lossTwins: losses, winTwins: wins, blockedPicks };
  const prefix = typeof rep.reason === 'string' && rep.reason.trim() ? `${rep.reason.trim()} ` : '';
  rep.reason = `${prefix}Pass: this setup matches ${losses} graded losses against ${wins} wins on a sub-3-pillar spot.`.trim();
  // Keep the file's own invariant: a pass never keeps wager prose.
  stripContradictoryWagerProseOnPass(analysis);
}

/**
 * Stamps `legOutcome` (win/loss/push) on each final pick from the settled per-leg outcomes,
 * matched by row id, then event id plus side. Never adds or removes a pick.
 */
function applyLegOutcomeStamps<T extends Record<string, any>>(
  analysis: T,
  legOutcomes?: Array<Record<string, any>>,
): void {
  if (!analysis || !Array.isArray(legOutcomes) || legOutcomes.length === 0) return;
  const picks = Array.isArray((analysis as any).picks) ? (analysis as any).picks : [];
  if (picks.length === 0) return;
  const norm = (value: unknown) => String(value ?? '').trim().toLowerCase();

  for (const pick of picks) {
    if (!pick || typeof pick !== 'object') continue;
    const pickRow = norm(pick.row ?? pick.rowId ?? pick.id);
    const pickEvent = norm(pick.eventId);
    const pickSide = norm(pick.side ?? pick.pick ?? pick.selection ?? pick.pickName);
    const match = legOutcomes.find((leg) => {
      if (!leg || typeof leg !== 'object') return false;
      const legRow = norm(leg.pickId ?? leg.rowId ?? leg.row);
      if (legRow && pickRow && legRow === pickRow) return true;
      const legEvent = norm(leg.eventId);
      if (legEvent && pickEvent && legEvent !== pickEvent) return false;
      const legSide = norm(leg.pickName ?? leg.side);
      // Exact side only: `Over 221` must not stamp `Over 221.5`.
      return Boolean(legSide && pickSide && legSide === pickSide);
    });
    const outcome = norm(match?.outcome);
    if (outcome === 'win' || outcome === 'loss' || outcome === 'push') {
      pick.legOutcome = outcome;
    }
  }
}

/**
 * Enforces the authoritative Risk Critic verdict lock, normalizes contradictory
 * Manager `Risk Critic` scorecard verdicts when Pass 1 approved cleanly, always emits
 * explicit top-level boolean `wageringPass`, and enforces strict mutual exclusion:
 * - `criticApproved === false` => ALWAYS `picks: []` and `wageringPass: true`
 * - `criticApproved === true && picks.length > 0` => ALWAYS `wageringPass: false`
 */
export function assertScorecardVerdictConsistency<T extends Record<string, any>>(
  finalAnalysis: T
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object') {
    return finalAnalysis;
  }

  const rep = finalAnalysis as Record<string, any>;
  if (!Array.isArray(rep.scorecards) || rep.scorecards.length === 0) {
    return finalAnalysis;
  }

  const topCriticApproved = rep.criticApproved;
  const topWageringPass = rep.wageringPass;
  const picksCount = Array.isArray(rep.picks) ? rep.picks.length : 0;
  let hadConflict = false;

  const nextScorecards = rep.scorecards.map((sc: any) => {
    if (!sc || typeof sc !== 'object') return sc;
    const verdict = String(sc.verdict || '').trim().toLowerCase();
    const isCritic = isRiskCriticScorecard(sc);

    // Case 1: approve vs criticApproved: false
    if ((verdict === 'approve' || verdict === 'approved') && topCriticApproved === false) {
      hadConflict = true;
      return {
        ...sc,
        verdict: isCritic ? 'veto' : 'pass',
        criticApproved: false,
        wageringPass: true
      };
    }

    // Case 2: veto vs wageringPass: false (with surviving picks & criticApproved !== false)
    if (verdict === 'veto' && topWageringPass === false && picksCount > 0 && topCriticApproved !== false) {
      hadConflict = true;
      return {
        ...sc,
        verdict: 'approve',
        criticApproved: true,
        wageringPass: false
      };
    }

    // Case 3: pass with picks (wageringPass === false && picksCount > 0 && criticApproved !== false)
    if (verdict === 'pass' && topWageringPass === false && picksCount > 0 && topCriticApproved !== false) {
      hadConflict = true;
      return {
        ...sc,
        verdict: 'approve',
        criticApproved: true,
        wageringPass: false
      };
    }

    return sc;
  });

  if (hadConflict) {
    rep.scorecards = nextScorecards;
  }

  return finalAnalysis;
}

export function isSwarmVerdictV1Enabled(env?: Record<string, string | undefined>): boolean {
  const raw = String((env ?? (typeof process !== 'undefined' ? process.env : undefined))?.SWARM_VERDICT_V1 ?? '')
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'shadow';
}

const SIDE_MISMATCH_VETO_REASON_RX = /side[\s_-]*mismatch|spread[\s_-]*(?:value|side|sign)?[\s_-]*mismatch|row[\s_-]*side[\s_-]*mismatch/i;

export function isSideMismatchVetoReason(reason: unknown): boolean {
  return SIDE_MISMATCH_VETO_REASON_RX.test(String(reason ?? ''));
}

function sideMismatchRowFromReason(reason: string): string | null {
  const match = String(reason ?? '').match(/\bR\d+\b/i);
  return match ? match[0].toUpperCase() : null;
}

function buildVerdictV1FromReconciled(
  rep: Record<string, any>,
  options?: ReconcileFinalVerdictOptions
): VerdictV1 {
  const rawPicks = Array.isArray(rep.picks) ? rep.picks : [];
  const previousPicks = Array.isArray(rep.verdict_v1?.picks)
    ? rep.verdict_v1.picks
    : Array.isArray(rep.verdictV1?.picks)
      ? rep.verdictV1.picks
      : [];
  const previousPickFor = (pick: VerdictV1Pick): VerdictV1Pick | undefined =>
    previousPicks.find((prev: any) => {
      if (!prev || typeof prev !== 'object') return false;
      if (pick.row && prev.row) {
        if (String(prev.row).toUpperCase() !== pick.row) return false;
        return !pick.eventId || !prev.eventId || prev.eventId === pick.eventId;
      }
      return Boolean(pick.eventId && pick.side && prev.eventId === pick.eventId && prev.side === pick.side);
    });
  const signalFields = ['ensembleProb', 'ensembleSide', 'ci95', 'seatVotes', 'alignedPillars', 'proposingSeats'] as const;
  const picks: VerdictV1Pick[] = rawPicks.map((pk: any) => {
    const rawRow = pk?.row ?? pk?.rowId ?? pk?.id ?? null;
    const row = typeof rawRow === 'string' && rawRow.trim() ? rawRow.trim().toUpperCase() : null;
    const rawEv = pk?.eventId ?? pk?.event_id ?? null;
    const eventId = typeof rawEv === 'string' && rawEv.trim() ? rawEv.trim() : null;
    const rawSide = pk?.side ?? pk?.pick ?? pk?.selection ?? pk?.team ?? null;
    const side = typeof rawSide === 'string' && rawSide.trim() ? rawSide.trim() : null;
    const rawMarket = pk?.market ?? pk?.marketType ?? pk?.market_type ?? null;
    const market = typeof rawMarket === 'string' && rawMarket.trim() ? rawMarket.trim() : null;
    const rawLine = pk?.line ?? pk?.spread ?? pk?.total ?? null;
    const line =
      typeof rawLine === 'number' && Number.isFinite(rawLine)
        ? rawLine
        : typeof rawLine === 'string' && rawLine.trim()
          ? rawLine.trim()
          : null;
    const pick: VerdictV1Pick = { row, eventId, side, market, line };
    const previous = previousPickFor(pick);
    if (previous) {
      for (const field of signalFields) {
        if ((previous as any)[field] !== undefined) {
          (pick as any)[field] = (previous as any)[field];
        }
      }
    }
    const signals = options?.ensembleSignals;
    const signal = signals
      ? signals[ensembleSignalKey(eventId, row)] ??
        signals[ensembleSignalKey(eventId, null)] ??
        signals[ensembleSignalKey(null, row)] ??
        signals[ensembleSignalKey(null, null)]
      : undefined;
    return applyEnsembleSignal(pick, signal);
  });

  const rawVetoed = Array.isArray(options?.vetoedLegs)
    ? options.vetoedLegs
    : Array.isArray(rep.vetoedLegs)
      ? rep.vetoedLegs
      : Array.isArray(rep.verdict_v1?.vetoedLegs)
        ? rep.verdict_v1.vetoedLegs
        : [];
  const finalPickRows = new Set(
    picks.map((pk) => pk.row).filter((r): r is string => typeof r === 'string' && r.length > 0)
  );
  const proposedPickRows = new Set(
    (Array.isArray(options?.proposedPicks) ? options.proposedPicks : [])
      .map((pk: any) => {
        if (typeof pk === 'string') return sideMismatchRowFromReason(pk);
        const raw = pk?.row ?? pk?.rowId ?? pk?.id;
        return typeof raw === 'string' && /^R\d+$/i.test(raw.trim()) ? raw.trim().toUpperCase() : null;
      })
      .filter((r): r is string => Boolean(r))
  );
  const hasProposedPool = proposedPickRows.size > 0;
  const explicitApprovalContext =
    rep.criticApproved === true ||
    options?.criticVerdictApproved === true ||
    options?.criticPass1Approved === true;
  // L44/L56: a fixture-row-vs-tool-spread side mismatch on a row outside the clean
  // approved ticket is stale audit noise, not a veto of the final picks. Drop it even
  // when manager/critic approval flags are inconsistent, but keep side-mismatch vetoes
  // that target a final or proposed leg and keep every non-side-mismatch veto.
  const isForeignSideMismatchVeto = (row: string | null, reason: string): boolean => {
    if (!isSideMismatchVetoReason(reason)) return false;
    const targetRow = row || sideMismatchRowFromReason(reason);
    if (!targetRow) return false;
    if (finalPickRows.has(targetRow)) return false;
    if (hasProposedPool && proposedPickRows.has(targetRow)) return false;
    if (!hasProposedPool && finalPickRows.size === 0 && !explicitApprovalContext) return false;
    return true;
  };
  const vetoedLegs: VerdictV1VetoedLeg[] = rawVetoed
    .map((v: any) => {
      const rawRow = v?.rowId ?? v?.row ?? null;
      const row = typeof rawRow === 'string' && rawRow.trim() ? rawRow.trim().toUpperCase() : null;
      const rawEv = v?.eventId ?? v?.event_id ?? null;
      const eventId = typeof rawEv === 'string' && rawEv.trim() ? rawEv.trim() : null;
      const reason = String(v?.reason ?? '');
      return { row, eventId, reason };
    })
    .filter((v: VerdictV1VetoedLeg) => !isForeignSideMismatchVeto(v.row || null, v.reason));

  const hasPicks = picks.length > 0;
  const criticStatusNorm = String(rep.criticStatus || '').trim().toLowerCase();
  const outcome: VerdictV1['outcome'] =
    rep.finalOutcome === 'critic_unavailable' || rep.criticUnavailable === true || criticStatusNorm === 'unavailable'
      ? 'critic_unavailable'
      : rep.finalOutcome === 'critic_veto' || rep.criticBlanketVeto === true
        ? 'critic_veto'
        : undefined;
  const reasons = Array.isArray(rep.reasons)
    ? rep.reasons.map((r: unknown) => String(r ?? '').trim()).filter(Boolean).slice(0, 12)
    : [];
  return {
    picks,
    vetoedLegs,
    // Fail-closed/veto outcomes never keep an approved envelope with zero picks.
    criticApproved: hasPicks && rep.criticApproved === true && rep.wageringPass !== true,
    wageringPass: hasPicks ? rep.wageringPass === true : true,
    contractVersion: CONTRACT_VERSION,
    ...(outcome ? { outcome } : {}),
    ...(outcome && reasons.length > 0 ? { reasons } : {})
  };
}

/**
 * L29: Keep the verdict_v1 contract envelope aligned with the final picks and
 * critic decision. Called after every pick-clearing fail-closed/veto step and
 * before returning a workflow result so an earlier reconcile cannot leave
 * stale picks behind in verdict_v1.
 */
export function syncVerdictV1WithFinalAnalysis<T extends Record<string, any>>(
  finalAnalysis: T,
  options?: ReconcileFinalVerdictOptions
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) return finalAnalysis;
  const rep = finalAnalysis as Record<string, any>;
  if ('winProbHome' in rep || 'win_prob_home' in rep) return finalAnalysis;
  const hasExistingEnvelope = 'verdict_v1' in rep || 'verdictV1' in rep;
  if (!hasExistingEnvelope && !isSwarmVerdictV1Enabled()) return finalAnalysis;
  const next = buildVerdictV1FromReconciled(rep, options);
  rep.verdict_v1 = next;
  if ('verdictV1' in rep) rep.verdictV1 = next;
  return finalAnalysis;
}

/**
 * A Manager pass that already reports critic_unavailable is the honest fail-closed
 * outcome. Reconcile must keep it as-is instead of rewriting its reason/scorecards.
 */
export function isCriticUnavailablePass(finalAnalysis: any): boolean {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) return false;
  const picks = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks : [];
  if (picks.length > 0) return false;
  if (finalAnalysis.pass !== true && finalAnalysis.wageringPass !== true) return false;
  const explicit = String(
    finalAnalysis.verdict ??
      finalAnalysis.verdict_v1?.outcome ??
      finalAnalysis.verdictV1?.outcome ??
      finalAnalysis.finalOutcome ??
      ''
  ).trim().toLowerCase();
  if (explicit === 'critic_unavailable') return true;
  const reason = String(finalAnalysis.reason ?? '').trim().toLowerCase();
  if (reason === 'critic_unavailable') return true;
  const statusUnavailable =
    finalAnalysis.criticUnavailable === true ||
    String(finalAnalysis.criticStatus ?? '').trim().toLowerCase() === 'unavailable';
  return statusUnavailable && /critic/.test(reason) && /unavailable/.test(reason);
}

export interface ManagerReconcileReason {
  /** Short reason code for the forced rewrite. */
  code: string;
  /** Compact forcing state that explains the rewrite. */
  state: string;
}

/**
 * Classify a non critic_unavailable Manager rewrite by the state that forces it.
 * The returned code and state are written to the warning log and seat feedback.
 */
export function explainManagerReconcileReason(
  finalAnalysis: any,
  options?: ReconcileFinalVerdictOptions
): ManagerReconcileReason {
  const manager = finalAnalysis && typeof finalAnalysis === 'object' ? (finalAnalysis as Record<string, any>) : {};
  const bool = (value: unknown) => (typeof value === 'boolean' ? String(value) : 'undefined');
  const pickCount = Array.isArray(manager.picks) ? manager.picks.length : 0;
  const detVetoCount = Array.isArray(options?.deterministicVetoes) ? options!.deterministicVetoes!.length : 0;
  const vetoLegCount = Array.isArray(options?.vetoedLegs) ? options!.vetoedLegs!.length : 0;
  const vetoTextCount = Array.isArray(options?.vetoTexts) ? options!.vetoTexts!.length : 0;
  const approvedRowCount =
    (Array.isArray(options?.approvedRowIds) ? options!.approvedRowIds!.length : 0) +
    (Array.isArray(options?.approvedRows) ? options!.approvedRows!.length : 0);
  const criticUnavailableSignal =
    options?.criticUnavailable === true ||
    options?.criticAuditFailed === true ||
    manager.criticUnavailable === true ||
    String(options?.criticStatus ?? manager.criticStatus ?? '').trim().toLowerCase() === 'unavailable';
  const verificationSkippedSignal =
    options?.verificationSkipped === true ||
    manager.verificationSkipped === true ||
    manager.verification?.skipped === true;
  const verificationFailedSignal =
    !verificationSkippedSignal &&
    (
      options?.verificationSuccess === false ||
      options?.verificationApproved === false ||
      manager.verified === false ||
      manager.verification?.success === false
    );
  const approvedKeySet = buildCriticApprovedKeySet(manager, options);
  const picksOutsideApprovedSet =
    pickCount > 0 &&
    approvedKeySet.size > 0 &&
    !allPicksInCriticApprovedSet(manager, options);
  const criticVetoSignal =
    options?.criticBlanketVeto === true ||
    options?.hadFullVeto === true ||
    options?.criticVerdictApproved === false ||
    options?.criticPass1Approved === false ||
    detVetoCount > 0 ||
    vetoLegCount > 0 ||
    vetoTextCount > 0;
  let code = 'reconcile_state_mismatch';
  if (criticUnavailableSignal) code = 'critic_unavailable_fail_closed';
  else if (verificationSkippedSignal) code = 'verification_skipped';
  else if (verificationFailedSignal) code = 'verification_rejected';
  else if (criticVetoSignal) code = 'critic_veto_removed_picks';
  else if (pickCount === 0) code = 'no_accepted_picks';
  else if (picksOutsideApprovedSet) code = 'picks_not_critic_approved';
  else if (approvedRowCount > 0 || options?.criticScorecard) code = 'critic_allowlist_enforced';
  else if (pickCount > 0) code = 'picks_not_critic_approved';
  else if (manager.pass !== true || manager.wageringPass !== true) code = 'pass_state_mismatch';
  const state = [
    `managerPass=${bool(manager.pass)}`,
    `managerWageringPass=${bool(manager.wageringPass)}`,
    `managerPicks=${pickCount}`,
    `managerCriticApproved=${bool(manager.criticApproved)}`,
    `verificationSuccess=${bool(options?.verificationSuccess)}`,
    `verificationApproved=${bool(options?.verificationApproved)}`,
    `verificationSkipped=${bool(verificationSkippedSignal)}`,
    `verificationSkipReason=${String(options?.verificationSkipReason ?? manager.verificationSkipReason ?? manager.verification?.skipReason ?? '').trim() || 'none'}`,
    `criticPass1Approved=${bool(options?.criticPass1Approved)}`,
    `criticVerdictApproved=${bool(options?.criticVerdictApproved)}`,
    `criticUnavailable=${bool(criticUnavailableSignal)}`,
    `criticBlanketVeto=${bool(options?.criticBlanketVeto === true)}`,
    `criticAuditFailed=${bool(options?.criticAuditFailed === true)}`,
    `deterministicVetoes=${detVetoCount}`,
    `vetoedLegs=${vetoLegCount}`,
    `vetoTexts=${vetoTextCount}`,
    `approvedRowIds=${approvedRowCount}`
  ].join(' ');
  return { code, state };
}

/** Feedback reason text for a Manager reconcile rewrite: reason code plus forcing state. */
export function buildManagerReconcileRewriteReason(
  finalAnalysis: any,
  options?: ReconcileFinalVerdictOptions
): string {
  const reason = explainManagerReconcileReason(finalAnalysis, options);
  return `reasonCode=${reason.code} state=${reason.state}; manager final verdict and picks did not match verification, veto, or critic state`;
}

export function reconcileFinalVerdictAndPicks<T extends Record<string, any>>(
  finalAnalysis: T,
  options?: ReconcileFinalVerdictOptions
): T {
  if (isCriticUnavailablePass(finalAnalysis)) return finalAnalysis;
  const pickRowFingerprint = (analysis: any): string => {
    const picks = Array.isArray(analysis?.picks) ? analysis.picks : [];
    return picks
      .map((pk: any) => {
        if (typeof pk === 'string') return pk;
        return String(pk?.row ?? pk?.rowId ?? pk?.id ?? '');
      })
      .join('|');
  };
  const picksBefore = pickRowFingerprint(finalAnalysis);
  const result = reconcileFinalVerdictAndPicksCore(finalAnalysis, options);
  const picksChanged = picksBefore !== pickRowFingerprint(result);
  const vetoRelated = Boolean(
    options?.hadDeterministicVetoes ||
    options?.criticAuditFailed ||
    options?.criticUnavailable ||
    options?.criticBlanketVeto ||
    options?.criticVerdictApproved === false ||
    options?.criticPass1Approved === false ||
    options?.hadFullVeto ||
    (Array.isArray(options?.deterministicVetoes) && options!.deterministicVetoes!.length > 0) ||
    (Array.isArray(options?.vetoedLegs) && options!.vetoedLegs!.length > 0) ||
    (Array.isArray(options?.vetoTexts) && options!.vetoTexts!.some((t) => !/^Deterministic verification passed/i.test(String(t || '').trim())))
  );
  if (vetoRelated || picksChanged) {
    recomputeFinalComponentsAndScorecards(result, {
      hadDeterministicVetoes: true,
      criticUnavailable: options?.criticAuditFailed === true || options?.criticUnavailable === true,
      criticBlanketVeto: options?.criticBlanketVeto === true,
      criticStatus: options?.criticStatus,
      criticReason: typeof (result as any)?.reason === 'string' ? (result as any).reason : undefined,
      approvedRowIds: [
        ...(Array.isArray(options?.approvedRowIds) ? options!.approvedRowIds! : []),
        ...(Array.isArray(options?.approvedRows) ? options!.approvedRows! : [])
      ]
    });
  }
  const consistent = assertScorecardVerdictConsistency(result);
  if (
    consistent &&
    typeof consistent === 'object' &&
    Array.isArray((consistent as Record<string, any>).picks) &&
    (consistent as Record<string, any>).picks.length > 0 &&
    (options?.rowMap || (options?.headers && options.headers.length > 0) || options?.slateText)
  ) {
    const resolvedHeaders =
      options?.headers && options.headers.length > 0
        ? options.headers
        : (options?.slateText ? parseGameHeaders(options.slateText) : undefined);
    const resolvedRowMap =
      options?.rowMap ?? extractRowOptions(options?.slateText ? [options.slateText] : [], resolvedHeaders);
    if (resolvedRowMap.size > 0) {
      hydratePicksFromBoundRows((consistent as Record<string, any>).picks, resolvedRowMap, resolvedHeaders);
    }
  }
  if (consistent && typeof consistent === 'object') {
    normalizeFinalPickStakes(consistent as Record<string, any>);
  }
  if (
    consistent &&
    typeof consistent === 'object' &&
    !('winProbHome' in consistent) &&
    !('win_prob_home' in consistent)
  ) {
    syncVerdictV1WithFinalAnalysis(consistent as Record<string, any>, options);
  }
  return consistent;
}

export interface ManagerReconcileWarnMeta {
  runId?: string;
  gameId?: string;
}

function reconcilePickRowsForLog(analysis: any): string {
  const picks = Array.isArray(analysis?.picks) ? analysis.picks : [];
  const rows = picks.map((pk: any) => {
    if (typeof pk === 'string') return pk;
    return String(pk?.row ?? pk?.rowId ?? pk?.id ?? '').trim().toUpperCase() || '(no-row)';
  });
  return JSON.stringify(rows);
}

function reconcileVerdictForLog(analysis: any): string {
  if (!analysis || typeof analysis !== 'object') return 'unknown';
  const explicit = analysis.verdict ?? analysis.verdict_v1?.outcome ?? analysis.finalOutcome;
  const picksCount = Array.isArray(analysis.picks) ? analysis.picks.length : 0;
  if (analysis.pass === true || analysis.wageringPass === true) {
    return explicit !== undefined ? `pass(${String(explicit)})` : 'pass';
  }
  if (picksCount > 0 || analysis.wageringPass === false) {
    return explicit !== undefined ? `wager(${String(explicit)})` : 'wager';
  }
  return explicit !== undefined ? String(explicit) : 'unknown';
}

function reconcileBoolForLog(value: unknown): string {
  return typeof value === 'boolean' ? String(value) : 'undefined';
}

/**
 * Log the Manager's original verdict, picks and criticApproved next to the
 * verification/veto/critic state, as a warn line, before the engine rewrites it.
 * The expected values come from a clone so the live Manager object is untouched.
 */
export function warnManagerReconcileMismatch<T extends Record<string, any>>(
  finalAnalysis: T,
  options?: ReconcileFinalVerdictOptions,
  meta: ManagerReconcileWarnMeta = {}
): string | null {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) return null;
  let preview: Record<string, any>;
  try {
    const cloneFn = (globalThis as any).structuredClone;
    preview = typeof cloneFn === 'function'
      ? cloneFn(finalAnalysis)
      : JSON.parse(JSON.stringify(finalAnalysis));
  } catch {
    try {
      preview = JSON.parse(JSON.stringify(finalAnalysis));
    } catch {
      return null;
    }
  }
  const expected = reconcileFinalVerdictAndPicks(preview, options);
  if (JSON.stringify(expected) === JSON.stringify(finalAnalysis)) return null;
  const manager = finalAnalysis as Record<string, any>;
  if (isCleanVerifiedApprovedReconcile(manager, expected, options)) return null;
  const exp = expected as Record<string, any>;
  const reason = explainManagerReconcileReason(finalAnalysis, options);
  const line = [
    `reasonCode=${reason.code}`,
    `reasonState=${reason.state}`,
    '[ManagerReconcile] WARN manager disagreement before rewrite',
    `runId=${meta.runId || 'unknown'}`,
    `game=${meta.gameId || 'unknown'}`,
    `managerVerdict=${reconcileVerdictForLog(manager)}`,
    `managerPickRows=${reconcilePickRowsForLog(manager)}`,
    `managerCriticApproved=${reconcileBoolForLog(manager.criticApproved)}`,
    `managerWageringPass=${reconcileBoolForLog(manager.wageringPass)}`,
    `managerPass=${reconcileBoolForLog(manager.pass)}`,
    `expectedVerdict=${reconcileVerdictForLog(exp)}`,
    `expectedPickRows=${reconcilePickRowsForLog(exp)}`,
    `expectedCriticApproved=${reconcileBoolForLog(exp.criticApproved)}`,
    `expectedWageringPass=${reconcileBoolForLog(exp.wageringPass)}`,
    `expectedPass=${reconcileBoolForLog(exp.pass)}`,
    `verificationSuccess=${reconcileBoolForLog(options?.verificationSuccess)}`,
    `verificationApproved=${reconcileBoolForLog(options?.verificationApproved)}`,
    `criticPass1Approved=${reconcileBoolForLog(options?.criticPass1Approved)}`,
    `criticVerdictApproved=${reconcileBoolForLog(options?.criticVerdictApproved)}`,
    `criticBlanketVeto=${reconcileBoolForLog(options?.criticBlanketVeto === true)}`,
    `criticAuditFailed=${reconcileBoolForLog(options?.criticAuditFailed === true)}`,
    `deterministicVetoes=${Array.isArray(options?.deterministicVetoes) ? options!.deterministicVetoes!.length : 0}`,
    `vetoedLegs=${Array.isArray(options?.vetoedLegs) ? options!.vetoedLegs!.length : 0}`,
    `vetoTexts=${Array.isArray(options?.vetoTexts) ? options.vetoTexts!.length : 0}`
  ].join(' ');
  console.warn(line);
  return line;
}

function proposedPickRank(pk: any): number {
  for (const val of [pk?.evPercentage, pk?.edgePct, pk?.evPct]) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  const edgeText = String(pk?.edge ?? '').match(/-?\d+(?:\.\d+)?/);
  if (edgeText) return parseFloat(edgeText[0]);
  if (typeof pk?.confidence === 'number' && Number.isFinite(pk.confidence)) {
    return pk.confidence <= 1 ? pk.confidence : pk.confidence / 100;
  }
  return 0;
}

function proposedRowId(pk: any): string {
  if (typeof pk === 'string') {
    const match = pk.match(/\b(R\d+)\b/i);
    return match?.[1] ? match[1].toUpperCase() : '';
  }
  const raw = pk?.row ?? pk?.rowId ?? pk?.id;
  return typeof raw === 'string' && /^R\d+$/i.test(raw.trim()) ? raw.trim().toUpperCase() : '';
}

/**
 * One normalized key space for accepted picks and critic-approved picks. Row ids,
 * leg ids, and game/event id plus selection compare with the same case/space
 * normalization on both sides.
 */
function normalizeReconcileKeyText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function reconcilePickKeys(pk: any): string[] {
  const keys = new Set<string>();
  if (typeof pk === 'string') {
    const row = pk.match(/\bR\d+\b/i)?.[0]?.toUpperCase();
    if (row) keys.add(`row:${row}`);
    const text = normalizeReconcileKeyText(pk);
    if (text) keys.add(`sel:${text}`);
    return Array.from(keys);
  }
  if (!pk || typeof pk !== 'object') return [];
  const rawRow = pk.row ?? pk.rowId ?? pk.Row ?? pk.id;
  const rowMatch = rawRow !== undefined && rawRow !== null ? String(rawRow).match(/\bR\d+\b/i) : null;
  if (rowMatch?.[0]) keys.add(`row:${rowMatch[0].toUpperCase()}`);
  const leg = normalizeReconcileKeyText(pk.legId ?? pk.leg_id);
  if (leg) keys.add(`leg:${leg}`);
  const event = normalizeReconcileKeyText(pk.eventId ?? pk.event_id ?? pk.gameId ?? pk.game_id);
  const selection = normalizeReconcileKeyText(pk.selection ?? pk.side ?? pk.pick ?? pk.team ?? pk.pickName);
  if (event && selection) keys.add(`event:${event}|sel:${selection}`);
  if (selection && !event) keys.add(`sel:${selection}`);
  return Array.from(keys);
}

function buildCriticApprovedKeySet(
  analysis: any,
  options?: ReconcileFinalVerdictOptions
): Set<string> {
  const approved = new Set<string>();
  const add = (entry: any) => {
    for (const key of reconcilePickKeys(entry)) approved.add(key);
  };
  for (const list of [
    options?.approvedRowIds,
    options?.approvedRows,
    analysis?.approvedRowIds,
    analysis?.approvedRows
  ]) {
    if (Array.isArray(list)) for (const row of list) add(row);
  }
  for (const row of extractCriticScorecardApprovedRowIds(options?.criticScorecard)) add(row);
  const criticLegs =
    analysis?.criticRisks && Array.isArray(analysis.criticRisks.legs) ? analysis.criticRisks.legs : [];
  for (const leg of criticLegs) add(leg);
  return approved;
}

function allPicksInCriticApprovedSet(
  analysis: any,
  options?: ReconcileFinalVerdictOptions
): boolean {
  const picks = Array.isArray(analysis?.picks) ? analysis.picks : [];
  if (picks.length === 0) return false;
  const approved = buildCriticApprovedKeySet(analysis, options);
  if (approved.size === 0) return false;
  return picks.every((pk: any) => {
    const keys = reconcilePickKeys(pk);
    return keys.length > 0 && keys.some((key) => approved.has(key));
  });
}

function isCleanVerifiedApprovedReconcile(
  manager: any,
  expected: any,
  options?: ReconcileFinalVerdictOptions
): boolean {
  if (!manager || typeof manager !== 'object' || !expected || typeof expected !== 'object') return false;
  if (
    options?.verificationSkipped === true ||
    manager.verificationSkipped === true ||
    manager.verification?.skipped === true
  ) {
    return false;
  }
  if (
    options?.criticAuditFailed === true ||
    options?.criticUnavailable === true ||
    options?.criticBlanketVeto === true ||
    options?.hadFullVeto === true ||
    options?.criticPass1Approved === false ||
    options?.criticVerdictApproved === false ||
    manager.criticApproved === false
  ) {
    return false;
  }
  const detVetoCount = Array.isArray(options?.deterministicVetoes) ? options!.deterministicVetoes!.length : 0;
  const vetoLegCount = Array.isArray(options?.vetoedLegs) ? options!.vetoedLegs!.length : 0;
  const vetoTextCount = Array.isArray(options?.vetoTexts) ? options!.vetoTexts!.length : 0;
  if (detVetoCount > 0 || vetoLegCount > 0 || vetoTextCount > 0) return false;
  const verificationClean =
    options?.verificationSuccess !== false &&
    manager.verified !== false &&
    manager.verification?.success !== false &&
    (options?.verificationSuccess === true ||
      manager.verified === true ||
      manager.verification?.success === true);
  if (!verificationClean) return false;
  const managerPicks = Array.isArray(manager.picks) ? manager.picks : [];
  const expectedPicks = Array.isArray(expected.picks) ? expected.picks : [];
  if (managerPicks.length === 0 || expectedPicks.length !== managerPicks.length) return false;
  if (manager.wageringPass === true || manager.pass === true) return false;
  if (!allPicksInCriticApprovedSet(manager, options)) return false;
  if (!allPicksInCriticApprovedSet(expected, options)) return false;
  const pickIdentity = (pk: any): string => {
    const keys = reconcilePickKeys(pk);
    const rowKey = keys.find((key) => key.startsWith('row:'));
    if (rowKey) return rowKey;
    const legKey = keys.find((key) => key.startsWith('leg:'));
    if (legKey) return legKey;
    const eventSelKey = keys.find((key) => key.startsWith('event:'));
    if (eventSelKey) return eventSelKey;
    return keys.sort().join('|');
  };
  const managerIds = managerPicks.map(pickIdentity).sort();
  const expectedIds = expectedPicks.map(pickIdentity).sort();
  return managerIds.every((id: string, i: number) => id === expectedIds[i]);
}

function normalizeMatchText(text: string): string {
  return ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
}

/** The row's own side label, e.g. `ML Tennessee St Tigers(-650)` -> `tennessee st tigers`. */
function proposalSidePhrase(entry: RowOptionEntry): string {
  return entry.text
    .replace(/^\s*(?:ML|SPR|SPREAD|TOT|TOTAL|PROP)\s+/i, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[+-]\d+(?:\.\d+)?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A veto text names a proposed leg only when the full team phrase appears in it.
 * "Tennessee Volunteers" must not veto a Tennessee St leg, and short names like
 * "Army" or "Duke" must still match their own row.
 */
function vetoTextNamesProposalRow(
  text: string,
  entry: RowOptionEntry | undefined,
  options?: { allTeamLabels?: string[]; priceCounts?: Map<number, number> }
): boolean {
  const allTeamLabels = options?.allTeamLabels || [];
  if (!text || !entry?.text) return false;
  const haystack = normalizeMatchText(text);
  const side = proposalSidePhrase(entry);
  const sideWords = side.toLowerCase().split(/\s+/).filter(Boolean);
  const phrases = new Set<string>();
  if (side) phrases.add(side);
  const contextTeams = [entry.away, entry.home].filter((t): t is string => Boolean(t));
  const team = resolveTeamFromText(entry.text, entry.sport || '', contextTeams);
  if (team?.name) phrases.add(team.name);
  // Two-word school head ("tennessee st") matches; a single school word does not.
  if (sideWords.length >= 3) {
    const head = sideWords.slice(0, -1).join(' ');
    if (head.length >= 4) phrases.add(head);
  }
  for (const phrase of phrases) {
    const needle = normalizeMatchText(phrase);
    if (needle.trim().length >= 3 && haystack.includes(needle)) return true;
  }
  // Short team names ("Army", "Duke") match only when no other proposed team shares the word.
  const first = sideWords[0];
  if (first && first.length >= 3 && haystack.includes(normalizeMatchText(first))) {
    const conflicts = allTeamLabels.some((other) => {
      if (other.toLowerCase() === side.toLowerCase()) return false;
      const otherFirst = other.toLowerCase().split(/\s+/)[0] || '';
      return otherFirst === first || otherFirst.startsWith(`${first} `);
    });
    if (!conflicts) return true;
  }
  // Price only when the row price is unique among the proposals and the text names no other team.
  const odds = entry.text.match(/\(([+-]\d{2,4})\)/);
  if (!odds?.[1]) return false;
  const price = Math.abs(parseInt(odds[1], 10));
  if (!Number.isFinite(price) || options?.priceCounts?.get(price) !== 1) return false;
  const namesOtherTeam = allTeamLabels.some(
    (label) => normalizeMatchText(label) !== normalizeMatchText(side) && haystack.includes(normalizeMatchText(label))
  );
  if (namesOtherTeam) return false;
  return new RegExp(`(^|[^0-9])${price}([^0-9]|$)`).test(text);
}

function pickBestProposedSurvivor(picks: any[]): any | undefined {
  let best: any;
  let bestRank = -Infinity;
  for (const pk of picks) {
    if (!pk || typeof pk !== 'object') continue;
    const rank = proposedPickRank(pk);
    if (rank > bestRank) {
      best = pk;
      bestRank = rank;
    }
  }
  return best ?? picks.find((pk) => pk && typeof pk === 'object');
}

function reconcileFinalVerdictAndPicksCore<T extends Record<string, any>>(
  finalAnalysis: T,
  options?: ReconcileFinalVerdictOptions
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object') return finalAnalysis;

  const rep = finalAnalysis as Record<string, any>;
  if ('winProbHome' in rep || 'win_prob_home' in rep) {
    return finalAnalysis;
  }

  const pass1Approved =
    typeof options?.criticPass1Approved === 'boolean'
      ? options.criticPass1Approved
      : options?.criticVerdictApproved;
  const deterministicVetoesCount = Array.isArray(options?.deterministicVetoes)
    ? options.deterministicVetoes.length
    : 0;
  const verificationSkipped =
    options?.verificationSkipped === true ||
    rep.verificationSkipped === true ||
    rep.verification?.skipped === true;
  const hardFailureSignals = Boolean(
    options?.criticAuditFailed === true ||
      (!verificationSkipped &&
        (options?.verificationSuccess === false ||
          rep.verified === false ||
          rep.verification?.success === false))
  );
  const hadDeterministicVetoesRaw = Boolean(
    options?.hadDeterministicVetoes ||
      deterministicVetoesCount > 0 ||
      hardFailureSignals
  );

  const proposedPicks = Array.isArray(options?.proposedPicks) ? options!.proposedPicks! : [];
  const requestedVetoes = Array.isArray(options?.vetoedLegs) ? options!.vetoedLegs! : [];
  const vetoTexts = Array.isArray(options?.vetoTexts) ? options.vetoTexts : [];
  const rowMap = options?.rowMap;
  // A veto may only remove legs that were actually proposed. A veto that names another row
  // cannot turn a proposed ticket into a pass.
  const relevantVetoedLegs = proposedPicks.length > 0
    ? requestedVetoes.filter((v) => proposedPicks.some((pk) => pickMatchesVetoedTarget(pk, v)))
    : requestedVetoes;
  const vetoTextBlob = vetoTexts.join(' ');
  const textVetoedRows = new Set<string>();
  const allTeamLabels = rowMap
    ? Array.from(new Set(Array.from(rowMap.values()).map((e) => proposalSidePhrase(e).toLowerCase()).filter(Boolean)))
    : [];
  const priceCounts = new Map<number, number>();
  for (const pk of proposedPicks) {
    const rowId = proposedRowId(pk);
    const odds = rowMap?.get(rowId)?.text.match(/\(([+-]\d{2,4})\)/);
    if (!odds?.[1]) continue;
    const price = Math.abs(parseInt(odds[1], 10));
    priceCounts.set(price, (priceCounts.get(price) || 0) + 1);
  }
  if (vetoTextBlob.trim()) {
    for (const pk of proposedPicks) {
      const rowId = proposedRowId(pk);
      if (rowId && vetoTextNamesProposalRow(vetoTextBlob, rowMap?.get(rowId), { allTeamLabels, priceCounts })) textVetoedRows.add(rowId);
    }
  }
  // L44: when the critic explicitly approved clean proposed legs, an unrelated
  // fixture/tool side-mismatch veto on another row must not flip the
  // determination to a deterministic veto or drop the ticket.
  const vetoComparePicks = proposedPicks.length > 0
    ? proposedPicks
    : (Array.isArray(rep.picks) ? rep.picks : []);
  const foreignSideMismatchVetoes = requestedVetoes.filter((v) => {
    const reason = String(v?.reason ?? '');
    if (!isSideMismatchVetoReason(reason)) return false;
    const targetRow = v?.rowId ?? (v as any)?.row ?? sideMismatchRowFromReason(reason);
    const target = targetRow ? { ...v, rowId: String(targetRow).toUpperCase() } : v;
    return vetoComparePicks.length === 0 || !vetoComparePicks.some((pk) => pickMatchesVetoedTarget(pk, target));
  });
  const onlyForeignSideMismatchVetoes =
    pass1Approved === true &&
    !hardFailureSignals &&
    vetoComparePicks.length > 0 &&
    requestedVetoes.length > 0 &&
    requestedVetoes.every((v) => foreignSideMismatchVetoes.includes(v)) &&
    textVetoedRows.size === 0 &&
    options?.criticBlanketVeto !== true &&
    options?.hadFullVeto !== true;
  const hadDeterministicVetoes = onlyForeignSideMismatchVetoes ? false : hadDeterministicVetoesRaw;
  const isLegVetoed = (pk: any): boolean => {
    const rowId = proposedRowId(pk);
    if (rowId && textVetoedRows.has(rowId)) return true;
    return relevantVetoedLegs.some((v) => pickMatchesVetoedTarget(pk, v));
  };
  const survivingProposedPicks = proposedPicks.filter((pk) => !isLegVetoed(pk));

  // L61: critic approval is an allowlist of the critic's chosen picks. Manager picks
  // outside the critic scorecard/approved rows are removed; recovery below may only
  // restore critic-approved proposed legs.
  const criticScorecardApprovedRows = extractCriticScorecardApprovedRowIds(options?.criticScorecard);
  const explicitAllowlistRows = [
    ...(Array.isArray(options?.approvedRowIds) ? options!.approvedRowIds! : []),
    ...(Array.isArray(options?.approvedRows) ? options!.approvedRows! : []),
    ...criticScorecardApprovedRows
  ]
    .map((r) => String(r || '').trim().toUpperCase())
    .filter((r) => /^R\d+$/.test(r));
  const criticAllowlist = new Set<string>(explicitAllowlistRows);
  const criticAllowlistActive =
    pass1Approved === true &&
    criticAllowlist.size > 0 &&
    options?.criticBlanketVeto !== true &&
    options?.criticAuditFailed !== true &&
    !hardFailureSignals;
  // Manager-vs-veto contradiction: when the critic veto stands and the Manager
  // still names picks the critic did not explicitly approve, the final result
  // must be a clean pass with picks []. Never keep or rewrite survivors.
  const criticVetoStands = Boolean(
    options?.criticBlanketVeto === true ||
      options?.criticAuditFailed === true ||
      (pass1Approved === false && options?.verificationApproved !== true)
  );
  const managerHadOriginalPicks = Array.isArray(rep.picks) && rep.picks.length > 0;
  const managerPicksAllCriticApproved =
    managerHadOriginalPicks &&
    Array.isArray(rep.picks) &&
    rep.picks.every((pk: any) => {
      const rowId = proposedRowId(pk);
      return Boolean(rowId && criticAllowlist.has(rowId));
    });
  const managerContradictsCriticVeto =
    criticVetoStands && managerHadOriginalPicks && !managerPicksAllCriticApproved;
  let allowlistRemovedAllPicks = false;
  if (criticAllowlistActive && Array.isArray(rep.picks) && rep.picks.length > 0) {
    const beforeCount = rep.picks.length;
    const kept = rep.picks.filter((pk: any) => criticAllowlist.has(proposedRowId(pk)));
    if (kept.length !== beforeCount) {
      rep.picks = kept;
      allowlistRemovedAllPicks = kept.length === 0;
      if (kept.length === 1 && beforeCount > 1) rep.downgradedToSingle = true;
    }
  }

  // A compiled ticket may keep a leg the critic vetoed. Remove only the vetoed legs.
  let compiledSurvivorsKept = false;
  if (
    Array.isArray(rep.picks) &&
    rep.picks.length > 0 &&
    (relevantVetoedLegs.length > 0 || textVetoedRows.size > 0) &&
    !managerContradictsCriticVeto
  ) {
    const compiled = rep.picks as any[];
    const kept = compiled.filter((pk) => !isLegVetoed(pk));
    if (kept.length !== compiled.length) {
      rep.picks = kept;
      if (kept.length === 1 && compiled.length >= 2) rep.downgradedToSingle = true;
      if (kept.length > 0) {
        compiledSurvivorsKept = true;
        rep.wageringPass = false;
        rep.pass = false;
        if (rep.status === 'no_play') delete rep.status;
        if (Array.isArray(rep.scorecards)) {
          rep.scorecards = rep.scorecards.map((sc: any) =>
            isRiskCriticScorecard(sc)
              ? {
                  ...sc,
                  seat: sc.seat || 'Risk Critic',
                  verdict: 'approve',
                  criticApproved: true,
                  wageringPass: false,
                  notes: 'Vetoed legs removed; surviving legs kept.'
                }
              : sc
          );
        }
      }
    }
  }

  const currentPicksCount = Array.isArray(rep.picks) ? rep.picks.length : 0;
  const authoritativelyApproved =
    pass1Approved === true &&
    !hadDeterministicVetoes &&
    options?.hadFullVeto !== true &&
    currentPicksCount > 0 &&
    !managerContradictsCriticVeto;

  if (authoritativelyApproved) {
    rep.criticApproved = true;
    rep.wageringPass = false;
    if (Array.isArray(rep.scorecards)) {
      rep.scorecards = rep.scorecards.map((sc: any) => {
        if (!isRiskCriticScorecard(sc)) return sc;
        return {
          ...sc,
          seat: sc.seat || 'Risk Critic',
          verdict: 'approve',
          criticApproved: true,
          wageringPass: false
        };
      });
    }
    // P9b: a clean approval still cannot carry a thin spot that graded losses dominate.
    enforceLossTwinGate(finalAnalysis, options?.lossTwins, options?.winTwins);
    return finalAnalysis;
  }

  const resolvedApproved = resolveFinalCriticApproved(rep, {
    criticAuditFailed: options?.criticAuditFailed,
    criticUnavailable: options?.criticUnavailable,
    criticStatus: options?.criticStatus,
    criticBlanketVeto: options?.criticBlanketVeto,
    criticVerdictApproved: allowlistRemovedAllPicks ? false : pass1Approved,
    verificationSuccess: verificationSkipped ? undefined : options?.verificationSuccess,
    verificationApproved: allowlistRemovedAllPicks ? false : options?.verificationApproved,
    verificationSkipped,
    hadFullVeto: options?.hadFullVeto,
    hadDeterministicVetoes
  });

  const approved = resolvedApproved || compiledSurvivorsKept;
  rep.criticApproved = approved;

  // A proposed leg survives only when the Critic explicitly approved that row (or when
  // the forecast gate verifier restores an allowlisted row). Vetoing another leg no
  // longer implicitly restores an unapproved survivor: no bare "exception" approvals.
  const criticUnavailable =
    options?.criticUnavailable === true ||
    options?.criticAuditFailed === true ||
    String(options?.criticStatus || rep.criticStatus || '').trim().toLowerCase() === 'unavailable' ||
    rep.criticUnavailable === true;
  const criticBlanketVeto =
    options?.criticBlanketVeto === true ||
    rep.criticBlanketVeto === true ||
    (Array.isArray(rep.scorecards) &&
      rep.scorecards.some((sc: any) => isRiskCriticScorecard(sc) && isBlanketCriticScorecard(sc)));
  const approvedRowIds = new Set<string>(
    criticAllowlistActive
      ? Array.from(criticAllowlist)
      : [
          ...(Array.isArray(options?.approvedRowIds) ? options!.approvedRowIds! : []),
          ...(Array.isArray(options?.approvedRows) ? options!.approvedRows! : []),
          ...criticScorecardApprovedRows,
          ...(Array.isArray(rep.approvedRowIds) ? rep.approvedRowIds : []),
          ...(Array.isArray(rep.approvedRows) ? rep.approvedRows : [])
        ]
          .map((r) => String(r || '').trim().toUpperCase())
          .filter((r) => /^R\d+$/.test(r))
  );
  const approvedExceptionPool = survivingProposedPicks.filter((pk) => approvedRowIds.has(proposedRowId(pk)));
  const survivorPool = criticAllowlistActive
    ? survivingProposedPicks.filter((pk) => criticAllowlist.has(proposedRowId(pk)))
    : (!criticUnavailable ? approvedExceptionPool : []);
  const verificationFailed =
    !verificationSkipped &&
    (options?.verificationSuccess === false ||
      rep.verified === false ||
      rep.verification?.success === false);
  // Never override an approved pass or a failed verification with a survivor.
  // An explicit Manager pass (picks [], pass/wageringPass true) also stays a pass.
  const managerExplicitPass =
    currentPicksCount === 0 && (rep.pass === true || rep.wageringPass === true);
  const canRestore =
    !criticUnavailable &&
    !approved &&
    !verificationFailed &&
    !managerContradictsCriticVeto &&
    !managerExplicitPass;
  if (canRestore && currentPicksCount === 0 && survivorPool.length > 0) {
    const best = pickBestProposedSurvivor(survivorPool);
    if (best) {
      const survivorRow = String(best.row ?? best.rowId ?? best.id ?? '').trim().toUpperCase();
      const survivorLabel =
        normalizeWhitespace(
          String(best.side ?? best.pick ?? best.selection ?? best.team ?? survivorRow ?? '')
        ) || survivorRow || 'the proposed leg';
      const vetoedLabels = relevantVetoedLegs
        .map((v) => [v.teamLabel, v.rowId ? `(${v.rowId})` : ''].filter(Boolean).join(' ').trim())
        .filter(Boolean);
      const vetoedTextLabels = Array.from(textVetoedRows).map((rowId) => `(${rowId})`);
      const allVetoedLabels = vetoedLabels.length > 0 ? vetoedLabels : vetoedTextLabels;
      const reasonText = `Risk Critic explicitly approved ${survivorLabel}${survivorRow ? ` (${survivorRow})` : ''}${allVetoedLabels.length > 0 ? `; vetoed ${allVetoedLabels.join(', ')}` : ''}; kept as a single wager.`;
      rep.picks = [best];
      rep.criticApproved = true;
      rep.wageringPass = false;
      rep.pass = false;
      delete rep.criticUnavailable;
      delete rep.criticBlanketVeto;
      if (rep.criticStatus && String(rep.criticStatus).toLowerCase() === 'unavailable') delete rep.criticStatus;
      rep.downgradedToSingle = true;
      rep.ui_title = 'Single Wager';
      if (rep.status === 'no_play') delete rep.status;
      rep.summary = reasonText;
      rep.analysis = reasonText;
      rep.reason = reasonText;
      if (Array.isArray(rep.scorecards)) {
        rep.scorecards = rep.scorecards.map((sc: any) => {
          if (!isRiskCriticScorecard(sc)) return sc;
          return {
            ...sc,
            seat: sc.seat || 'Risk Critic',
            verdict: 'approve',
            criticApproved: true,
            wageringPass: false,
            notes: allVetoedLabels.length > 0
              ? `Vetoed ${allVetoedLabels.join(', ')}; ${survivorLabel} explicitly approved.`
              : `${survivorLabel} explicitly approved.`
          };
        });
      }
      return finalAnalysis;
    }
  }

  if (!approved) {
    const syncRejectedScorecards = () => {
      if (!Array.isArray(rep.scorecards)) return;
      rep.scorecards = rep.scorecards.map((sc: any) => {
        if (!sc || typeof sc !== 'object') return sc;
        const seatName = String(sc.seat || sc.role || '').trim();
        const isCritic = isRiskCriticScorecard(sc);
        const isCompilerOrManager = /\b(?:godview|compiler|manager|orchestrator|synthesis)\b/i.test(seatName);
        if (!isCritic && !isCompilerOrManager) return sc;
        const verdictNorm = String(sc.verdict || '').trim().toLowerCase();
        if (isCritic) {
          return {
            ...sc,
            seat: sc.seat || 'Risk Critic',
            verdict: 'veto',
            criticApproved: false,
            wageringPass: true
          };
        }
        if (verdictNorm === 'approve' || verdictNorm === 'approved' || verdictNorm === 'propose' || sc.criticApproved === true || sc.wageringPass === false) {
          const prevNotes = typeof sc.notes === 'string' ? sc.notes : '';
          const hasProposeText = /\b(?:propos|recommend|approv|compil(?:ed|ing)\s+\d+-leg)/i.test(prevNotes);
          return {
            ...sc,
            verdict: 'pass',
            criticApproved: false,
            wageringPass: true,
            ...(hasProposeText || !prevNotes.trim()
              ? { notes: 'Passed after verification rejection; no wagers recommended.' }
              : {})
          };
        }
        return sc;
      });
    };

    if (options?.preserveCleanSubsetPicks === true && currentPicksCount > 0 && !managerContradictsCriticVeto) {
      rep.criticApproved = false;
      rep.wageringPass = true;
      syncRejectedScorecards();
      return finalAnalysis;
    }

    const initialCount = Math.max(
      options?.initialPicks?.length ?? 0,
      currentPicksCount,
      relevantVetoedLegs.length,
      proposedPicks.length
    );
    const hadAnyCandidateOrPicks =
      initialCount > 0 ||
      Boolean(options?.vetoTexts?.length) ||
      Boolean(relevantVetoedLegs.length);

    rep.picks = [];
    if (Array.isArray(rep.components)) {
      rep.components = rep.components.filter((c: any) => {
        if (!c || typeof c !== 'object') return false;
        if (c.type === 'DataTable') {
          const title = String(c.props?.title || '');
          if (/\b(?:selected|recommended)\s+(?:wagers?|bets?|picks?|plays?)|parlay\s+legs?\b/i.test(title)) {
            return false;
          }
          return true;
        }
        return c.type === 'InsightList';
      });
    }

    // A pass with no veto evidence must not claim a veto. Without this guard the
    // fallback reason ("did not approve") becomes a fabricated veto rationale.
    if (hadAnyCandidateOrPicks && (requestedVetoes.length > 0 || vetoTexts.length > 0)) {
      const normalizedVetoTexts =
        Array.isArray(options?.vetoTexts) && options.vetoTexts.length > 0
          ? options.vetoTexts
          : (typeof rep.reason === 'string' && rep.reason.trim()
              ? [rep.reason.trim()]
              : ['All proposed selections were vetoed by the Risk Critic.']);
      normalizePassIfAllLegsVetoed(rep, Math.max(initialCount, 1), true, {
        vetoTexts: normalizedVetoTexts,
        vetoedLegs: relevantVetoedLegs,
        seatScorecards: options?.seatScorecards,
        criticApproved: false
      });
    }
    rep.criticApproved = false;
    rep.wageringPass = true;
    rep.pass = true;
    rep.status = 'no_play';
    syncRejectedScorecards();
    if (criticUnavailable) {
      const unavailableMsg = 'NO PLAY: Risk Critic is unavailable (failed or degraded); no valid critic approval exists, so this run fails closed.';
      rep.ui_title = 'NO PLAY — Risk Critic Unavailable';
      rep.criticStatus = 'unavailable';
      rep.criticUnavailable = true;
      rep.reason = unavailableMsg;
      rep.summary = unavailableMsg;
      rep.analysis = unavailableMsg;
    } else if (criticBlanketVeto && options?.preserveCleanSubsetPicks !== true) {
      const blanketMsg = /blanket|NO PLAY|no row-specific/i.test(String(rep.reason || ''))
        ? String(rep.reason)
        : 'NO PLAY: Risk Critic issued a blanket veto with no approved picks and no row-specific exceptions.';
      rep.ui_title = 'NO PLAY';
      rep.reason = blanketMsg;
      rep.summary = blanketMsg;
      rep.analysis = blanketMsg;
    }
    stripContradictoryWagerProseOnPass(finalAnalysis);
    applyLegOutcomeStamps(finalAnalysis, options?.legOutcomes);
    enforceLossTwinGate(finalAnalysis, options?.lossTwins, options?.winTwins);
    return finalAnalysis;
  }

  // resolvedApproved === true
  const survivingCount = Array.isArray(rep.picks) ? rep.picks.length : 0;
  rep.wageringPass = survivingCount === 0;
  if (survivingCount > 0 && Array.isArray(rep.scorecards)) {
    rep.scorecards = rep.scorecards.map((sc: any) => {
      if (!isContradictoryManagerVetoScorecard(sc, survivingCount)) return sc;
      return {
        ...sc,
        seat: sc.seat || 'Risk Critic',
        verdict: 'approve',
        criticApproved: true,
        wageringPass: false
      };
    });
  }
  if (rep.wageringPass === true && survivingCount === 0) {
    stripContradictoryWagerProseOnPass(finalAnalysis);
  }
  applyLegOutcomeStamps(finalAnalysis, options?.legOutcomes);
  enforceLossTwinGate(finalAnalysis, options?.lossTwins, options?.winTwins);

  return finalAnalysis;
}

export interface MissingPicksSchemaAuditResult {
  pass: boolean;
  citedRows: string[];
  fromDataTable: string[];
  fromProse: boolean;
  feedback?: string;
}

const SLATE_OVERVIEW_TABLE_TITLE_REGEX = /\b(?:slate\s+overview|full\s+slate|odds\s+board|available\s+board|scoreboard)\b/i;
const ROW_PASS_OR_VETO_STATUS_REGEX = /^(?:veto(?:ed)?|pass(?:ed)?|no[\s_-]*bet|no[\s_-]*play|skip(?:ped)?|reject(?:ed)?)$/i;
const WAGER_RECOMMENDATION_PROSE_REGEX =
  /\b(?:construct\s+(?:a|the)?[^.\n]{0,40}\bparlay|build\s+(?:a|the)?[^.\n]{0,40}\bparlay|place\s+(?:a|the)\s+(?:[^.\n]{0,25})?(?:parlay|bet|wager|play)|proceed\s+with\s+(?:a|the|selected|this)?[^.\n]{0,30}\b(?:parlay|bet|wager|legs?|plays?|picks?)|proceed\s+with\b|selected\s+legs?\b|recommended\s+(?:legs?|picks?|bets?|wagers?|plays?|parlay)\b|lock\s+in\b|risk\s+critic\s+approved\s+(?:all|every|both|the))\b/i;
const EXPLICIT_PASS_PROSE_REGEX =
  /\b(?:bottom-?line\s+call:\s*(?:pass|no[\s_-]*bet|no[\s_-]*play)|no[\s_-]*bet\s+recommendation|pass(?:ing)?\s+on\s+(?:this\s+|all\s+)?slate|do\s+not\s+(?:place|bet|wager)|cannot\s+construct\s+(?:a\s+)?(?:valid\s+)?parlay|no\s+playable\s+(?:legs?|wagers?|bets?)|no\s+qualified\s+wagers?|no\s+bets?\s+recommended)\b/i;
const RECOMMENDATION_TABLE_TITLE_OR_COL_REGEX = /\b(?:recommend|bet|pick|parlay|play|selection|card|leg)\b/i;

function collectRowIdsFromString(text: string, validRowMap: Map<string, RowOptionEntry>): string[] {
  const found: string[] = [];
  if (!text) return found;
  const rx = /\b(R\d+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) {
    const rid = m[1]?.toUpperCase();
    if (!rid) continue;
    if ((validRowMap.size === 0 || validRowMap.has(rid)) && !found.includes(rid)) {
      found.push(rid);
    }
  }
  return found;
}

/**
 * Deterministic schema guard (S1.2):
 * Detects missing or empty top-level `picks[]` when `summary`/`analysis` or a `DataTable`
 * recommends placing wagers or cites valid board `R#` rows.
 */
export function auditMissingPicksSchemaViolation(
  proposal: any,
  headers?: GameHeader[],
  slateText?: unknown
): MissingPicksSchemaAuditResult {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return { pass: true, citedRows: [], fromDataTable: [], fromProse: false };
  }
  if ('winProbHome' in proposal || 'win_prob_home' in proposal) {
    return { pass: true, citedRows: [], fromDataTable: [], fromProse: false };
  }
  if (Array.isArray(proposal.picks) && proposal.picks.length > 0) {
    return { pass: true, citedRows: [], fromDataTable: [], fromProse: false };
  }

  const slateStr = typeof slateText === 'string'
    ? slateText
    : (slateText && typeof slateText === 'object' && typeof (slateText as any).fullBoard === 'string'
        ? (slateText as any).fullBoard
        : '');
  const effHeaders = headers && headers.length > 0 ? headers : (slateStr ? parseGameHeaders(slateStr) : []);
  const rowMap = extractRowOptions(slateStr ? [slateStr] : [], effHeaders);

  const fromDataTable: string[] = [];
  if (Array.isArray(proposal.components)) {
    for (const comp of proposal.components) {
      if (!comp || typeof comp !== 'object' || comp.type !== 'DataTable' || !comp.props) continue;
      const title = String(comp.props.title || '');
      if (SLATE_OVERVIEW_TABLE_TITLE_REGEX.test(title)) continue;
      const rows = Array.isArray(comp.props.rows) ? comp.props.rows : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const rowStatus = String(row.status ?? row.verdict ?? row.action ?? row.recommendation ?? '').trim();
        if (rowStatus && ROW_PASS_OR_VETO_STATUS_REGEX.test(rowStatus)) continue;
        const prioritizedValues = [
          row.row,
          row.Row,
          row.id,
          row.ID,
          row.rowId,
          ...Object.values(row)
        ]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .join(' ');
        for (const rid of collectRowIdsFromString(prioritizedValues, rowMap)) {
          if (!fromDataTable.includes(rid)) fromDataTable.push(rid);
        }
      }
    }
  }

  const proseParts = [proposal.summary, proposal.analysis]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  const proseText = proseParts.join('\n');
  const fromProse = Boolean(
    proseText &&
    WAGER_RECOMMENDATION_PROSE_REGEX.test(proseText) &&
    !EXPLICIT_PASS_PROSE_REGEX.test(proseText)
  );

  const proseRows = fromProse ? collectRowIdsFromString(proseText, rowMap) : [];
  const citedRows: string[] = [];
  for (const rid of [...fromDataTable, ...proseRows]) {
    if (!citedRows.includes(rid)) citedRows.push(rid);
  }

  if (fromDataTable.length > 0 || fromProse) {
    const rowLabel = citedRows.length > 0 ? `[${citedRows.join(', ')}]` : 'selected legs';
    return {
      pass: false,
      citedRows,
      fromDataTable,
      fromProse,
      feedback: `Schema violation: top-level 'picks' array is missing or empty while summary/analysis/DataTable recommend ${rowLabel}. Populate top-level 'picks' with exact pick objects for those rows and set wageringPass: false.`
    };
  }

  return { pass: true, citedRows: [], fromDataTable: [], fromProse: false };
}

export function isMissingPicksSchemaViolationFeedback(text: unknown): boolean {
  return typeof text === 'string' && /Schema violation:\s*top-level 'picks' array is missing or empty/i.test(text);
}

function getStructuredPickRowId(pk: any): string | undefined {
  if (!pk || typeof pk !== 'object') {
    if (typeof pk === 'string') {
      const m = pk.match(/\b(R\d+)\b/i);
      const group = m?.[1];
      return group ? group.toUpperCase() : undefined;
    }
    return undefined;
  }
  for (const raw of [pk.row, pk.Row, pk.rowId, pk.id]) {
    if (typeof raw === 'string') {
      const m = raw.trim().match(/\b(R\d+)\b/i);
      const group = m?.[1];
      if (group) return group.toUpperCase();
    }
  }
  const sideText = [pk.side, pk.pick, pk.selection, pk.team]
    .filter((v): v is string => typeof v === 'string')
    .join(' ');
  const m = sideText.match(/\b(R\d+)\b/i);
  const group = m?.[1];
  return group ? group.toUpperCase() : undefined;
}

function isCleanSpecialistPickCandidate(pk: any): boolean {
  if (!pk || typeof pk !== 'object' || Array.isArray(pk)) return false;
  if (pk.vetoed === true || /^veto/i.test(String(pk.verdict || pk.status || '').trim())) return false;
  return Boolean(getStructuredPickRowId(pk));
}

function parseNonCriticPicksFromCompiledText(compiledReportsText?: string): any[] {
  if (!compiledReportsText || typeof compiledReportsText !== 'string') return [];
  const extracted: any[] = [];
  // Match seat blocks like `[QuantSpecialist Report]:\n{...}` or raw JSON blocks
  const seatBlockRx = /(?:^|\n)\[([^\]]+?)\]:\s*\n([^\n]*(?:\n(?!\[[^\]]+?\]:)[^\n]*)*)/g;
  let match: RegExpExecArray | null;
  let matchedAnyBlock = false;
  while ((match = seatBlockRx.exec(compiledReportsText)) !== null) {
    matchedAnyBlock = true;
    const seatHeader = match[1] || '';
    if (/risk\s*critic|\bcritic\b/i.test(seatHeader)) continue;
    const body = (match[2] || '').trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      const seatRole = String(parsed?.role || parsed?.seat || seatHeader);
      if (/risk\s*critic|\bcritic\b/i.test(seatRole)) continue;
      if (Array.isArray(parsed?.picks)) {
        for (const pk of parsed.picks) {
          if (isCleanSpecialistPickCandidate(pk)) extracted.push(pk);
        }
      }
    } catch {
      // Fallback: extract embedded `"picks":[...]` array if truncated after picks
      const picksMatch = /"picks"\s*:\s*(\[[\s\S]*?\])(?=\s*[,}])/i.exec(body);
      const picksJson = picksMatch?.[1];
      if (picksJson) {
        try {
          const arr = JSON.parse(picksJson);
          if (Array.isArray(arr)) {
            for (const pk of arr) {
              if (isCleanSpecialistPickCandidate(pk)) extracted.push(pk);
            }
          }
        } catch {
          // ignore unparseable fragment
        }
      }
    }
  }

  if (!matchedAnyBlock) {
    const picksMatch = /"picks"\s*:\s*(\[[\s\S]*?\])(?=\s*[,}])/i.exec(compiledReportsText);
    const picksJson = picksMatch?.[1];
    if (picksJson) {
      try {
        const arr = JSON.parse(picksJson);
        if (Array.isArray(arr)) {
          for (const pk of arr) {
            if (isCleanSpecialistPickCandidate(pk)) extracted.push(pk);
          }
        }
      } catch {
        // ignore
      }
    }
  }
  return extracted;
}

/**
 * Collects unique non-vetoed Pass 1 specialist pick objects from explicit `specialistPicks`
 * and/or serialized `compiledReportsText`.
 */
export function extractSpecialistPicksFromSources(
  explicitPicks?: any[],
  compiledReportsText?: string
): any[] {
  const combined = [
    ...(Array.isArray(explicitPicks) ? explicitPicks : []),
    ...parseNonCriticPicksFromCompiledText(compiledReportsText)
  ];
  const deduped: any[] = [];
  const seenRowIds = new Set<string>();
  for (const pk of combined) {
    if (!isCleanSpecialistPickCandidate(pk)) continue;
    const rowId = getStructuredPickRowId(pk);
    if (!rowId || seenRowIds.has(rowId)) continue;
    seenRowIds.add(rowId);
    deduped.push(pk);
  }
  return deduped;
}

/**
 * Deterministic fallback hydration (S1.3):
 * When Manager still omits/empties `picks[]` on final output despite Critic approval,
 * cites valid non-vetoed board `R#` rows across `DataTable`/`summary`/`analysis`,
 * and matching Pass 1 specialist pick objects exist for those exact rows, hydrates
 * `finalAnalysis.picks` and sets `wageringPass: false`.
 */
export function hydrateMissingPicksFromSpecialists<T extends Record<string, any>>(
  finalAnalysis: T,
  options: {
    specialistPicks?: any[];
    compiledReportsText?: string;
    headers?: GameHeader[];
    slateText?: string;
    vetoedLegs?: VetoedLegTarget[];
    coveredEventIds?: string[];
    criticVerdictApproved?: boolean;
    approvedRowIds?: string[];
  }
): { hydrated: boolean; hydratedPicks: any[]; citedRows: string[] } {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }
  const rep = finalAnalysis as Record<string, any>;
  if ('winProbHome' in rep || 'win_prob_home' in rep) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }
  if (Array.isArray(rep.picks) && rep.picks.length > 0) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }
  if (options.criticVerdictApproved === false) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }
  const criticApprovedRun = options.criticVerdictApproved === true || rep.criticApproved === true;
  if (!criticApprovedRun) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }

  const headers = options.headers && options.headers.length > 0
    ? options.headers
    : (options.slateText ? parseGameHeaders(options.slateText) : []);
  const schemaCheck = auditMissingPicksSchemaViolation(rep, headers, options.slateText);
  if (schemaCheck.pass || schemaCheck.citedRows.length === 0) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }

  const approvedRowIds = new Set(
    (Array.isArray(options.approvedRowIds) ? options.approvedRowIds : [])
      .map((r) => String(r || '').trim().toUpperCase())
      .filter((r) => /^R\d+$/.test(r))
  );
  const citedRowsInScope = approvedRowIds.size > 0
    ? schemaCheck.citedRows.filter(rid => approvedRowIds.has(rid))
    : schemaCheck.citedRows;
  if (citedRowsInScope.length === 0) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }
  const vetoedRows = new Set(
    (options.vetoedLegs || [])
      .map(vl => (vl?.rowId ? vl.rowId.toUpperCase() : ''))
      .filter(Boolean)
  );
  const targetRows = citedRowsInScope.filter(rid => !vetoedRows.has(rid));
  if (targetRows.length === 0 || targetRows.length !== citedRowsInScope.length) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }

  const specialistPool = extractSpecialistPicksFromSources(
    options.specialistPicks,
    options.compiledReportsText
  );
  if (specialistPool.length === 0) {
    return { hydrated: false, hydratedPicks: [], citedRows: [] };
  }

  const poolByRow = new Map<string, any>();
  for (const pk of specialistPool) {
    const rid = getStructuredPickRowId(pk);
    if (rid && !poolByRow.has(rid)) {
      poolByRow.set(rid, pk);
    }
  }

  const matched: any[] = [];
  for (const rid of targetRows) {
    const found = poolByRow.get(rid);
    if (!found) {
      return { hydrated: false, hydratedPicks: [], citedRows: targetRows };
    }
    matched.push({ ...JSON.parse(JSON.stringify(found)), row: rid });
  }

  const coveredPicks = options.coveredEventIds && options.coveredEventIds.length > 0
    ? filterPicksByCoverage(matched, options.coveredEventIds, headers)
    : matched;
  if (coveredPicks.length === 0 || coveredPicks.length !== targetRows.length) {
    return { hydrated: false, hydratedPicks: [], citedRows: targetRows };
  }

  rep.picks = coveredPicks;
  rep.wageringPass = false;
  rep.pass = false;
  rep.criticApproved = true;
  if (rep.status === 'no_play') {
    delete rep.status;
  }

  return { hydrated: true, hydratedPicks: coveredPicks, citedRows: targetRows };
}

/**
 * Ensures `wageringPass: true` with empty `picks: []` never coexists with contradictory
 * "construct/place a parlay" prose or recommendation DataTables.
 */
export function stripContradictoryWagerProseOnPass<T extends Record<string, any>>(finalAnalysis: T): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) {
    return finalAnalysis;
  }
  const rep = finalAnalysis as Record<string, any>;
  if ('winProbHome' in rep || 'win_prob_home' in rep) {
    return finalAnalysis;
  }
  if (!Array.isArray(rep.picks) || rep.picks.length > 0 || rep.wageringPass !== true) {
    return finalAnalysis;
  }

  if (Array.isArray(rep.components)) {
    rep.components = rep.components.filter((comp: any) => {
      if (!comp || typeof comp !== 'object') return false;
      if (comp.type !== 'DataTable' || !comp.props) return true;
      const title = String(comp.props.title || '');
      if (SLATE_OVERVIEW_TABLE_TITLE_REGEX.test(title)) return true;
      if (RECOMMENDATION_TABLE_TITLE_OR_COL_REGEX.test(title)) return false;
      const cols = Array.isArray(comp.props.columns) ? comp.props.columns : [];
      if (cols.some((c: any) => /^(?:pick|leg|selection|bet|side|parlay)$/i.test(String(c?.key || c?.header || '')))) {
        return false;
      }
      const rows = Array.isArray(comp.props.rows) ? comp.props.rows : [];
      const hasActiveRowRefs = rows.some((row: any) => {
        if (!row || typeof row !== 'object') return false;
        const st = String(row.status ?? row.verdict ?? row.action ?? '').trim();
        if (st && ROW_PASS_OR_VETO_STATUS_REGEX.test(st)) return false;
        return /\bR\d+\b/i.test(Object.values(row).map(v => String(v ?? '')).join(' '));
      });
      return !hasActiveRowRefs;
    });
  }

  const hasContradictoryText = (txt: unknown): boolean =>
    typeof txt === 'string' &&
    WAGER_RECOMMENDATION_PROSE_REGEX.test(txt) &&
    !EXPLICIT_PASS_PROSE_REGEX.test(txt);

  if (hasContradictoryText(rep.summary) || hasContradictoryText(rep.analysis)) {
    const rawReason = typeof rep.reason === 'string' && rep.reason.trim() && !hasContradictoryText(rep.reason)
      ? rep.reason.trim()
      : '';
    const passMsg = rawReason
      ? (/^pass\b/i.test(rawReason) ? rawReason : `Pass: ${rawReason}`)
      : 'Pass: No qualified wagers approved on this slate; no bets recommended.';
    rep.summary = passMsg;
    rep.analysis = passMsg;
    rep.reason = passMsg;
    if (!rep.ui_title || /\bparlay\b|\bpicks?\b|\blegs?\b/i.test(String(rep.ui_title))) {
      rep.ui_title = 'Pass';
    }
    rep.pass = true;
    if (!rep.status) rep.status = 'no_play';
  }

  return finalAnalysis;
}

const DETERMINISTIC_VETO_FLAG_REGEX =
  /^(?:injury_misattribution|row_side_mismatch|spread_side_mismatch|spread_value_mismatch|missing_market_coverage|ungrounded_claim|contra_steam_misread|sharp_contra_steam|symmetric_injury_misread|model_signal_misread|duplicate_leg|critic_did_not_audit|pull_before_pass)$/i;

const NO_FATAL_CONTRADICTION_REGEX = /\bno\s+fatal\b/i;

export interface UncitedBlanketVetoResult {
  isUncitedBlanketVeto: boolean;
  reason?: 'contradictory_no_fatal_with_zero_vetoed_legs' | 'uncited_blanket_veto_zero_legs';
}

/**
 * Detects invalid Risk Critic blanket vetoes when zero deterministic verifiers failed:
 * 1) Critic emits `"No fatal ..."` while returning `pass: false` / `verdict: "veto"` and `vetoedLegs.length === 0`.
 * 2) Critic returns `verdict: "veto"` / `pass: false` / `criticApproved: false` with `vetoedLegs.length === 0`,
 *    `vetoedClaims.length === 0`, zero cited `R#` row IDs, and zero deterministic veto flags.
 */
export function detectUncitedBlanketCriticVeto(options: {
  report: Record<string, any>;
  vetoedLegs?: VetoedLegTarget[];
  vetoedClaims?: string[];
  hasDeterministicFailures?: boolean;
  criticSkippedAudit?: boolean;
}): UncitedBlanketVetoResult {
  const { report, vetoedLegs, vetoedClaims, hasDeterministicFailures, criticSkippedAudit } = options;
  if (!report || typeof report !== 'object') {
    return { isUncitedBlanketVeto: false };
  }
  if (hasDeterministicFailures || criticSkippedAudit) {
    return { isUncitedBlanketVeto: false };
  }

  const verdictStr = typeof report.verdict === 'string' ? report.verdict.trim() : '';
  const explicitVetoVerdict = /^(?:veto|vetoed|reject|rejected|fail|failed)$/i.test(verdictStr);
  const scorecardVetoNotes: string[] = [];
  let hasCitedScorecardVeto = false;
  if (Array.isArray(report.scorecards)) {
    for (const sc of report.scorecards) {
      if (!sc || typeof sc !== 'object') continue;
      const scVerdict = String(sc.verdict || '').trim();
      const scNotes = String(sc.notes || sc.note || sc.reason || '').trim();
      if (scNotes) scorecardVetoNotes.push(scNotes);
      if (SCORECARD_VETO_VERDICT_REGEX.test(scVerdict) || sc.criticApproved === false) {
        if (/\bR\d+\b/i.test(scNotes)) {
          hasCitedScorecardVeto = true;
        }
      }
    }
  }

  const indicatesVeto =
    report.pass === false ||
    report.criticApproved === false ||
    explicitVetoVerdict ||
    (Array.isArray(report.scorecards) &&
      report.scorecards.some(
        (sc: any) =>
          sc &&
          typeof sc === 'object' &&
          (SCORECARD_VETO_VERDICT_REGEX.test(String(sc.verdict || '').trim()) || sc.criticApproved === false)
      ));

  if (!indicatesVeto) {
    return { isUncitedBlanketVeto: false };
  }

  const explicitReportVetoedLegs = Array.isArray(report.vetoedLegs)
    ? report.vetoedLegs.filter((x: any) => Boolean(x && (typeof x !== 'string' || x.trim())))
    : [];
  const totalVetoedLegs = (Array.isArray(vetoedLegs) ? vetoedLegs.length : 0) + explicitReportVetoedLegs.length;
  const totalVetoedClaims = Array.isArray(vetoedClaims) ? vetoedClaims.length : 0;

  if (totalVetoedLegs > 0 || totalVetoedClaims > 0 || hasCitedScorecardVeto) {
    return { isUncitedBlanketVeto: false };
  }

  const combinedText = [
    verdictStr,
    typeof report.feedback === 'string' ? report.feedback.trim() : '',
    typeof report.summary === 'string' ? report.summary.trim() : '',
    typeof report.analysis === 'string' ? report.analysis.trim() : '',
    typeof report.reason === 'string' ? report.reason.trim() : '',
    ...scorecardVetoNotes
  ]
    .filter(Boolean)
    .join(' ');

  if (NO_FATAL_CONTRADICTION_REGEX.test(combinedText)) {
    return {
      isUncitedBlanketVeto: true,
      reason: 'contradictory_no_fatal_with_zero_vetoed_legs'
    };
  }

  const flags = Array.isArray(report.flags) ? report.flags.map((f: any) => String(f || '').trim()).filter(Boolean) : [];
  const hasDeterministicFlag = flags.some(f => DETERMINISTIC_VETO_FLAG_REGEX.test(f));
  if (hasDeterministicFlag) {
    return { isUncitedBlanketVeto: false };
  }

  const hasCitedRowId = /\bR\d+\b/i.test(combinedText);
  if (!hasCitedRowId) {
    return {
      isUncitedBlanketVeto: true,
      reason: 'uncited_blanket_veto_zero_legs'
    };
  }

  return { isUncitedBlanketVeto: false };
}

/** True for critic seat ids/roles such as `critic`, `Risk Critic`, `Verification Critic`. */
export function isCriticSeatLabel(label: unknown): boolean {
  const norm = String(label ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!norm) return false;
  return norm === 'risk' || /\bcritic\b/.test(norm) || /\brisk\s+auditor\b/.test(norm);
}

/**
 * A scorecard critic veto with no approved picks: `status: 'no_play'`, `picks: []`,
 * `status: 'unavailable'`, or an explicit blanket veto marker. This is never approval.
 */
export function isBlanketCriticScorecard(sc: any): boolean {
  if (!sc || typeof sc !== 'object') return false;
  const status = String(sc.status || '').trim().toLowerCase();
  const verdict = String(sc.verdict || '').trim().toLowerCase();
  if (status === 'no_play' || status === 'no play' || status === 'unavailable') return true;
  if (sc.criticApproved === false && sc.approve_all === false) return true;
  if (sc.approve_all === false) return true;
  if (Array.isArray(sc.picks) && sc.picks.length === 0) {
    if (sc.approve_all === true) return false;
    if (status === 'ok' && /^(?:approve|approved)$/.test(verdict) && sc.criticApproved !== false) return false;
    if (/^(?:approve|approved)$/.test(verdict) && sc.criticApproved !== false) return false;
    return true;
  }
  if (/^(?:veto|vetoed|reject|rejected)$/.test(verdict)) {
    const explicit = sc.vetoedLegs ?? sc.vetoedRowIds ?? sc.vetoedRows;
    if (Array.isArray(explicit) && explicit.length === 0) return true;
    const notes = String(sc.notes ?? sc.note ?? sc.reason ?? sc.summary ?? '');
    if (sc.approve_all === false && !/\bR\d+\b/i.test(notes)) return true;
  }
  return false;
}

/**
 * L61: row ids explicitly chosen by a structured critic scorecard's `picks`.
 * Critic approval is an allowlist of these rows; veto, blank, unstructured,
 * and blanket scorecards approve no rows.
 */
export function extractCriticScorecardApprovedRowIds(sc: any): string[] {
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return [];
  if (sc.unstructured === true) return [];
  if (sc.approve_all === false) return [];
  const verdict = String(sc.verdict || '').trim().toLowerCase();
  if (/^(?:veto|vetoed|reject|rejected|no[\s_-]*play)$/.test(verdict)) return [];
  if (isBlanketCriticScorecard(sc)) return [];
  const rows = new Set<string>();
  for (const pk of Array.isArray(sc.picks) ? sc.picks : []) {
    const raw = typeof pk === 'string'
      ? pk
      : (pk && typeof pk === 'object' ? (pk.row ?? pk.rowId ?? pk.id) : undefined);
    if (typeof raw !== 'string') continue;
    const match = raw.match(/\b(R\d+)\b/i);
    if (match?.[1]) rows.add(match[1].toUpperCase());
  }
  return Array.from(rows);
}

function normalizeSeatLabelKey(value: unknown): string {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Post-filter final scorecards to seats that actually produced parsed output.
 * Manager-generated scorecards for a failed/degraded/absent seat are removed.
 */
export function filterFinalScorecardsToParsedSeats<T extends Record<string, any>>(
  finalAnalysis: T,
  options: {
    parsedSeats?: Array<{ seat?: unknown; role?: unknown; id?: unknown; name?: unknown } | string>;
    degradedSeats?: string[];
  }
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object') return finalAnalysis;
  const rep = finalAnalysis as Record<string, any>;
  if (!Array.isArray(rep.scorecards)) return finalAnalysis;
  const degradedKeys = new Set(
    (options.degradedSeats || []).map((d) => normalizeSeatLabelKey(d)).filter(Boolean)
  );
  const allowedKeys = new Set<string>();
  for (const entry of options.parsedSeats || []) {
    const labels = typeof entry === 'string'
      ? [entry]
      : [entry?.seat, entry?.role, entry?.id, entry?.name].filter((v) => v !== undefined && v !== null && String(v).trim());
    const keys = labels.map(normalizeSeatLabelKey).filter(Boolean);
    if (keys.length === 0) continue;
    if (keys.some((k) => degradedKeys.has(k))) continue;
    for (const key of keys) allowedKeys.add(key);
  }
  rep.scorecards = rep.scorecards.filter((sc: any) => {
    if (!sc || typeof sc !== 'object' || sc.unstructured) return false;
    const key = normalizeSeatLabelKey(sc.seat ?? sc.role ?? sc.name ?? '');
    return Boolean(key && allowedKeys.has(key));
  });
  return finalAnalysis;
}

function shapePickRowId(pk: any): string {
  const raw = String(pk?.row ?? pk?.rowId ?? pk?.id ?? '').trim().toUpperCase();
  return /^R\d+$/.test(raw) ? raw : '';
}

function rewriteLegCountText(value: string, picksCount: number): string {
  if (typeof value !== 'string' || !value) return value;
  const n = Math.max(0, picksCount);
  return value
    .replace(/\b\d+\s*[-‑–]\s*legs?\b/gi, (matched) => {
      if (n <= 0) return 'no-play';
      const sep = matched.match(/\s*[-‑–]\s*/)?.[0] ?? '-';
      const legWord = /Leg/.test(matched) ? 'Leg' : 'leg';
      return `${n}${sep}${legWord}`;
    })
    .replace(/\b\d+\s+leg\s+parlay\b/gi, () => (n <= 0 ? 'no-play slate' : `${n}-leg parlay`))
    .replace(/\b\d+\s+legs?\b/gi, (matched) => {
      if (n <= 0) return 'no-play';
      const legWord = /\blegs\b/i.test(matched) ? 'legs' : 'leg';
      return `${n} ${legWord}`;
    });
}

export interface RecomputeFinalComponentsOptions {
  hadDeterministicVetoes?: boolean;
  criticUnavailable?: boolean;
  criticStatus?: string;
  criticBlanketVeto?: boolean;
  criticReason?: string;
  criticReasons?: string[];
  approvedRowIds?: string[];
}

function normalizeCriticReasons(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((r) => String(r ?? '').trim())
    .filter(Boolean)
    .slice(0, 12);
}

/**
 * After any deterministic veto (or critic-unavailable fail-closed), sync top-level
 * verdict fields, components, and scorecards to the final pick count so stale
 * `3-Leg` labels, removed-leg rows, or stale approvals cannot remain.
 */
export function recomputeFinalComponentsAndScorecards<T extends Record<string, any>>(
  finalAnalysis: T,
  options?: RecomputeFinalComponentsOptions
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) return finalAnalysis;
  const rep = finalAnalysis as Record<string, any>;
  if ('winProbHome' in rep || 'win_prob_home' in rep) return finalAnalysis;

  const optionsStatus = String(options?.criticStatus || '').trim().toLowerCase();
  const statusNorm = String(rep.criticStatus || '').trim().toLowerCase();
  const forceUnavailable =
    options?.criticUnavailable === true || optionsStatus === 'unavailable' || statusNorm === 'unavailable' || rep.criticUnavailable === true;
  const forceBlanket = options?.criticBlanketVeto === true || rep.criticBlanketVeto === true || statusNorm === 'blanket_veto';

  if (forceUnavailable) {
    rep.picks = [];
    rep.pass = true;
    rep.wageringPass = true;
    rep.criticApproved = false;
    rep.status = 'no_play';
    rep.criticStatus = 'unavailable';
    rep.criticUnavailable = true;
    rep.finalOutcome = 'critic_unavailable';
    rep.verdictBuiltWithoutCritic = true;
    rep.repairCause = 'critic_unavailable';
    rep.ui_title = 'NO PLAY — Risk Critic Unavailable';
    const rawDetail = typeof options?.criticReason === 'string' ? options.criticReason.trim() : '';
    const reason = rawDetail
      ? (/\bno\s+play\b/i.test(rawDetail) && /critic|risk/i.test(rawDetail) && /unavailable|failed|degraded/i.test(rawDetail)
          ? rawDetail
          : `NO PLAY: ${/critic|risk/i.test(rawDetail) ? rawDetail : `Risk Critic unavailable — ${rawDetail}`}`)
      : 'NO PLAY: Risk Critic is unavailable (failed or degraded); no valid critic approval exists, so this run fails closed.';
    const reasons = normalizeCriticReasons(options?.criticReasons ?? rep.reasons);
    rep.reasons = reasons.length > 0 ? reasons : [rawDetail || reason];
    rep.reason = reason;
    rep.summary = reason;
    rep.analysis = reason;
    delete rep.downgradedToSingle;
  } else if (forceBlanket) {
    rep.picks = [];
    rep.pass = true;
    rep.wageringPass = true;
    rep.criticApproved = false;
    rep.status = 'no_play';
    rep.criticBlanketVeto = true;
    rep.finalOutcome = 'critic_veto';
    rep.ui_title = 'NO PLAY';
    const rawDetail = typeof options?.criticReason === 'string' ? options.criticReason.trim() : '';
    const reason = rawDetail
      ? (/\bno\s+play\b/i.test(rawDetail) ? rawDetail : `NO PLAY: ${rawDetail}`)
      : 'NO PLAY: Risk Critic issued a blanket veto with no approved picks and no row-specific exceptions.';
    const reasons = normalizeCriticReasons(options?.criticReasons ?? rep.reasons);
    rep.reasons = reasons.length > 0 ? reasons : [rawDetail || reason];
    rep.reason = reason;
    rep.summary = reason;
    rep.analysis = reason;
    delete rep.downgradedToSingle;
  } else {
    if (!Array.isArray(rep.picks)) rep.picks = [];
    const picksCount = rep.picks.length;
    const hasPicks = picksCount > 0;
    const approvedFinal = rep.criticApproved === true && hasPicks && rep.wageringPass !== true;

    if (!hasPicks) {
      rep.wageringPass = true;
      rep.pass = true;
      if (!rep.status) rep.status = 'no_play';
      if (rep.criticApproved !== true) rep.criticApproved = false;
    } else if (approvedFinal) {
      rep.wageringPass = false;
      if (rep.status === 'no_play') delete rep.status;
      delete rep.criticBlanketVeto;
      if (rep.criticStatus && String(rep.criticStatus).toLowerCase() === 'unavailable') delete rep.criticStatus;
    }

    const activePickRows = new Set(rep.picks.map(shapePickRowId).filter(Boolean));
    if (typeof rep.ui_title === 'string') {
      const hadLegCount = /\b\d+\s*[-‑–]\s*legs?\b|\b\d+\s+leg\s+parlay\b/i.test(rep.ui_title);
      if (!hasPicks) {
        if (hadLegCount || (/\bparlay\b|\b\d+-leg\b|\bpicks?\b|\bwagers?\b/i.test(rep.ui_title) && !/insufficient|pass|no[\s_-]?play|unavailable|unaudited/i.test(rep.ui_title))) {
          rep.ui_title = 'Pass';
        }
      } else if (picksCount === 1 && hadLegCount) {
        rep.ui_title = 'Single Wager';
      } else {
        rep.ui_title = rewriteLegCountText(rep.ui_title, picksCount);
      }
    }
    for (const key of ['summary', 'analysis', 'reason']) {
      if (typeof rep[key] === 'string') rep[key] = rewriteLegCountText(rep[key], picksCount);
    }

    const extractRowIdsFromUnknown = (value: unknown): string[] => {
      const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
      return Array.from(new Set((text.match(/\bR\d+\b/gi) || []).map((r) => r.toUpperCase())));
    };
    const isWagerTableTitle = (title: string) =>
      !SLATE_OVERVIEW_TABLE_TITLE_REGEX.test(title) &&
      (RECOMMENDATION_TABLE_TITLE_OR_COL_REGEX.test(title) ||
        /\b(?:selected|recommended|final|active|parlay)\s+(?:legs?|wagers?|picks?|bets?|plays?|card|ticket)\b|\bparlay\s+legs?\b/i.test(title));
    const isWagerMetric = (title: string, value: unknown) =>
      /\b(?:legs?|parlay|wagers?|picks?|plays?|selected|card)\b/i.test(`${title} ${String(value ?? '')}`);
    const isWagerInsightListTitle = (title: string) =>
      /\b(?:selected|recommended|final|active|parlay)\s+(?:legs?|wagers?|picks?|bets?|plays?|card|ticket)\b|\bparlay\s+legs?\b/i.test(title);

    const srcComponents = Array.isArray(rep.components) ? rep.components : [];
    const nextComponents: any[] = [];
    for (const rawComp of srcComponents) {
      if (!rawComp || typeof rawComp !== 'object') continue;
      const comp: any = { ...rawComp, props: rawComp.props && typeof rawComp.props === 'object' ? { ...rawComp.props } : rawComp.props };
      const props = comp.props && typeof comp.props === 'object' ? comp.props : null;
      const title = String(props?.title ?? comp.title ?? '');
      const type = String(comp.type || '');

      if (!hasPicks) {
        if (type === 'DataTable') {
          if (SLATE_OVERVIEW_TABLE_TITLE_REGEX.test(title)) {
            nextComponents.push(comp);
            continue;
          }
          if (isWagerTableTitle(title)) continue;
          const rows = Array.isArray(props?.rows) ? props.rows : [];
          const hasActiveRows = rows.some((row: any) => {
            if (!row || typeof row !== 'object') return false;
            const st = String(row.status ?? row.verdict ?? row.action ?? '').trim();
            if (st && ROW_PASS_OR_VETO_STATUS_REGEX.test(st)) return false;
            return extractRowIdsFromUnknown(row).length > 0;
          });
          if (hasActiveRows) continue;
          if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, 0);
          nextComponents.push(comp);
        } else if (type === 'MetricCard') {
          if (isWagerMetric(title, props?.value)) continue;
          if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, 0);
          if (props && typeof props.value === 'string') props.value = rewriteLegCountText(props.value, 0);
          nextComponents.push(comp);
        } else if (type === 'InsightList') {
          if (isWagerInsightListTitle(title)) continue;
          if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, 0);
          if (props && Array.isArray(props.insights)) {
            props.insights = props.insights.map((ins: any) => {
              if (typeof ins === 'string') return rewriteLegCountText(ins, 0);
              if (ins && typeof ins === 'object' && typeof ins.message === 'string') {
                return { ...ins, message: rewriteLegCountText(ins.message, 0) };
              }
              return ins;
            });
          }
          nextComponents.push(comp);
        } else {
          if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, 0);
          nextComponents.push(comp);
        }
        continue;
      }

      if (type === 'DataTable') {
        if (SLATE_OVERVIEW_TABLE_TITLE_REGEX.test(title)) {
          nextComponents.push(comp);
          continue;
        }
        if (isWagerTableTitle(title)) {
          if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, picksCount);
          if (props && Array.isArray(props.rows)) {
            const rows = props.rows;
            const rowsHaveIds = rows.some((row: any) => extractRowIdsFromUnknown(row).length > 0);
            if (rowsHaveIds) {
              const filteredRows = rows.filter((row: any) => {
                const ids = extractRowIdsFromUnknown(row);
                return ids.length === 0 || ids.some((id) => activePickRows.has(id));
              });
              props.rows = filteredRows;
              if (filteredRows.length === 0) continue;
            }
          }
          nextComponents.push(comp);
        } else {
          nextComponents.push(comp);
        }
      } else if (type === 'MetricCard') {
        if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, picksCount);
        if (isWagerMetric(title, props?.value)) {
          if (props) {
            if (typeof props.value === 'number') props.value = picksCount;
            else if (typeof props.value === 'string' && /^\s*\d+\s*$/.test(props.value)) props.value = String(picksCount);
            else if (typeof props.value === 'string') props.value = rewriteLegCountText(props.value, picksCount);
            if (typeof props.subtitle === 'string') props.subtitle = rewriteLegCountText(props.subtitle, picksCount);
          }
        }
        nextComponents.push(comp);
      } else if (type === 'InsightList') {
        if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, picksCount);
        if (props && Array.isArray(props.insights)) {
          props.insights = props.insights
            .map((ins: any) => {
              if (typeof ins === 'string') return rewriteLegCountText(ins, picksCount);
              if (ins && typeof ins === 'object' && typeof ins.message === 'string') {
                return { ...ins, message: rewriteLegCountText(ins.message, picksCount) };
              }
              return ins;
            })
            .filter((ins: any) => {
              const text = typeof ins === 'string' ? ins : String(ins?.message ?? '');
              const ids = extractRowIdsFromUnknown(text);
              return ids.length === 0 || ids.some((id) => activePickRows.has(id));
            });
          if (isWagerInsightListTitle(title) && props.insights.length === 0) continue;
        }
        nextComponents.push(comp);
      } else {
        if (props && typeof props.title === 'string') props.title = rewriteLegCountText(props.title, picksCount);
        if (props && typeof props.value === 'string') props.value = rewriteLegCountText(props.value, picksCount);
        nextComponents.push(comp);
      }
    }
    if (Array.isArray(rep.components)) rep.components = nextComponents;

    if (Array.isArray(rep.scorecards)) {
      rep.scorecards = rep.scorecards.map((sc: any) => {
        if (!sc || typeof sc !== 'object') return sc;
        const next: any = { ...sc };
        const seat = String(next.seat ?? next.role ?? '');
        const isCritic = isCriticSeatLabel(seat) || isRiskCriticScorecard(next);
        const isManager = /\b(?:godview|compiler|manager|orchestrator|synthesis|coordinator)\b/i.test(seat);
        const verdictNorm = String(next.verdict || '').trim().toLowerCase();
        if (isCritic) {
          if (approvedFinal) {
            next.verdict = 'approve';
            next.criticApproved = true;
            next.wageringPass = false;
            if (String(next.status || '').toLowerCase() === 'no_play' || String(next.status || '').toLowerCase() === 'unavailable') delete next.status;
          } else if (forceUnavailable) {
            // An outage is not a veto: keep the critic card marked unavailable.
            next.verdict = 'unavailable';
            next.status = 'unavailable';
            next.criticApproved = false;
            next.wageringPass = true;
          } else {
            next.verdict = 'veto';
            next.criticApproved = false;
            next.wageringPass = true;
          }
        } else if (isManager) {
          if (approvedFinal) {
            if (!['propose', 'approve', 'approved'].includes(verdictNorm)) next.verdict = 'approve';
            next.criticApproved = true;
            next.wageringPass = false;
          } else if (['approve', 'approved', 'propose'].includes(verdictNorm) || next.criticApproved === true || next.wageringPass === false) {
            next.verdict = 'pass';
            next.criticApproved = false;
            next.wageringPass = true;
          }
        }
        if (typeof next.notes === 'string') next.notes = rewriteLegCountText(next.notes, picksCount);
        if (isManager || isCritic) {
          if (typeof next.picksCount === 'number') next.picksCount = picksCount;
        }
        return next;
      });
    }
  }

  syncVerdictV1WithFinalAnalysis(rep);
  return finalAnalysis;
}

/**
 * Final deterministic guard for critic integrity:
 * 1) Filter scorecards to actually parsed seats.
 * 2) Risk Critic failed/degraded/absent => NO PLAY + criticStatus unavailable, criticApproved false.
 * 3) Blanket critic veto without row-specific exceptions => NO PLAY (never approval/single wager).
 * 4) Recompute components/scorecards after deterministic vetoes.
 */
export function enforceCriticIntegrityOnFinalAnalysis<T extends Record<string, any>>(
  finalAnalysis: T,
  options: {
    parsedSeats?: Array<{ seat?: unknown; role?: unknown; id?: unknown; name?: unknown } | string>;
    degradedSeats?: string[];
    criticRequired?: boolean;
    criticParsed?: boolean;
    criticUnavailable?: boolean;
    criticBlanketVeto?: boolean;
    criticReason?: string;
    criticReasons?: string[];
    approvedRowIds?: string[];
    hadDeterministicVetoes?: boolean;
  }
): T {
  if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) return finalAnalysis;
  const rep = finalAnalysis as Record<string, any>;
  if ('winProbHome' in rep || 'win_prob_home' in rep) return finalAnalysis;

  const degradedSeats = Array.isArray(options.degradedSeats) ? options.degradedSeats : [];
  const degradedCriticLabels = degradedSeats.filter((s) => isCriticSeatLabel(s));
  const criticUnavailable =
    options.criticUnavailable === true ||
    degradedCriticLabels.length > 0 ||
    (options.criticRequired === true && options.criticParsed === false);

  const preFilterBlanket =
    options.criticBlanketVeto === true ||
    rep.criticBlanketVeto === true ||
    String(rep.criticStatus || '').trim().toLowerCase() === 'blanket_veto' ||
    (Array.isArray(rep.scorecards) &&
      rep.scorecards.some((sc: any) => (isCriticSeatLabel(sc?.seat || sc?.role) || isRiskCriticScorecard(sc)) && isBlanketCriticScorecard(sc)));

  if (Array.isArray(options.parsedSeats)) {
    filterFinalScorecardsToParsedSeats(finalAnalysis, {
      parsedSeats: options.parsedSeats,
      degradedSeats
    });
  }

  if (criticUnavailable) {
    const detail = options.criticReason
      ? options.criticReason
      : (degradedCriticLabels.length > 0
          ? `Risk Critic failed or is degraded (${degradedCriticLabels.join(', ')}).`
          : 'Risk Critic produced no parsed output.');
    recomputeFinalComponentsAndScorecards(finalAnalysis, {
      hadDeterministicVetoes: true,
      criticUnavailable: true,
      criticReason: detail,
      criticReasons: options.criticReasons
    });
    return finalAnalysis;
  }

  const approvedRowIds = new Set<string>(
    [
      ...(Array.isArray(options.approvedRowIds) ? options.approvedRowIds : []),
      ...(Array.isArray(rep.approvedRowIds) ? rep.approvedRowIds : []),
      ...(Array.isArray(rep.approvedRows) ? rep.approvedRows : [])
    ]
      .map((r) => String(r || '').trim().toUpperCase())
      .filter((r) => /^R\d+$/.test(r))
  );
  let allowlistTrimmed = false;
  if (approvedRowIds.size > 0 && Array.isArray(rep.picks) && rep.picks.length > 0) {
    const beforeCount = rep.picks.length;
    const kept = rep.picks.filter((pk: any) => approvedRowIds.has(shapePickRowId(pk)));
    if (kept.length !== beforeCount) {
      rep.picks = kept;
      allowlistTrimmed = true;
      if (kept.length === 0) {
        rep.criticApproved = false;
        rep.wageringPass = true;
        rep.pass = true;
        rep.status = 'no_play';
      } else if (kept.length === 1) {
        rep.downgradedToSingle = true;
      }
    }
  }
  const picks = Array.isArray(rep.picks) ? rep.picks : [];
  const picksCoveredByException =
    picks.length > 0 && picks.every((pk: any) => approvedRowIds.has(shapePickRowId(pk)));
  const criticBlanketVeto = preFilterBlanket && !picksCoveredByException;

  if (picksCoveredByException && !criticUnavailable) {
    rep.criticApproved = true;
    rep.wageringPass = false;
    rep.pass = false;
    delete rep.criticBlanketVeto;
    delete rep.criticUnavailable;
  }

  if (criticBlanketVeto) {
    recomputeFinalComponentsAndScorecards(finalAnalysis, {
      hadDeterministicVetoes: true,
      criticBlanketVeto: true,
      criticReason: options.criticReason,
      criticReasons: options.criticReasons
    });
    return finalAnalysis;
  }

  if (options.hadDeterministicVetoes || picksCoveredByException || allowlistTrimmed) {
    recomputeFinalComponentsAndScorecards(finalAnalysis, {
      hadDeterministicVetoes: true,
      approvedRowIds: Array.from(approvedRowIds),
      criticReason: options.criticReason,
      criticReasons: options.criticReasons
    });
  }
  if (allowlistTrimmed && Array.isArray(rep.picks) && rep.picks.length === 0) {
    stripContradictoryWagerProseOnPass(finalAnalysis);
  }

  syncVerdictV1WithFinalAnalysis(finalAnalysis);
  return finalAnalysis;
}

