/**
 * Critic premise contradiction auditing.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { getEventIdForPick, parseGameHeaders } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { extractAuthoritativeInjuries, matchTeamByLabel } from '../injuryAttribution.ts';
import { checkPickRowSideBinding, extractRowOptions } from '../marketRowBinding.ts';

import { extractSuccessfulEvidenceText } from './evidenceNumeric.ts';
import { escapeRegex, normalizeText, rxGroup } from './groundingRules.ts';
import type { GroundingAuditResult, TeamDescriptor, VetoedLegTarget } from './groundingRules.ts';
import { parseInjuryBalanceFromEvidence, parseSteamEntriesFromEvidence } from './injuryBalance.ts';
import { evaluateSideSignalConflict } from './sideSignalGuard.ts';
import { MODEL_SIGNAL_EXPLICIT_DIR_REGEX, MODEL_SIGNAL_NEGATED_REGEX, MODEL_SIGNAL_SUPPORT_REGEX, parseCompactSlateModelSignals } from './modelSignals.ts';
import type { ParsedModelSignal } from './modelSignals.ts';
import { BLANKET_MULTI_LEG_SUBJECT_REGEX, BLANKET_TWO_PILLAR_CLAIM_REGEX, CONTRA_STEAM_CONTRARIAN_REGEX, DEPLETION_MENTION_REGEX, DIRECTIONAL_OR_SHARP_STEAM_CLAIM_REGEX, FAVORABLE_STEAM_CLAIM_REGEX, GENERIC_PILLAR_FRAMEWORK_REGEX, HEALTH_ADVANTAGE_CLAIM_REGEX, HEALTH_BALANCED_ACK_REGEX, HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX, STEAM_NEGATED_OR_NEUTRAL_REGEX, STEAM_TOPIC_REGEX, UNCERTAIN_Q_HEALTH_CLAIM_REGEX, findFabricatedSteamShiftInClause, inferPickedRoleAndTeam, splitMultiLegSeatContext } from './steamParsing.ts';
import { SPORTS_CONTEXT_REGEX, buildTeamDescriptors, descriptorFromEntry, findTeamMentionsInText } from './teamDescriptors.ts';
import { buildVetoTargetFromPick } from './vetoRewrites.ts';
import { mergeVetoedClaims, mergeVetoedLegTargets } from './vetoTargets.ts';

/**
 * Reads the stale market marker the tool puts next to the event id in each
 * `[MARKET MOVEMENT: <id> | <market>]` header.
 */
/**
 * Reads the stale flags from structured get_market_movement tool records.
 * This is the primary source; the header text parse is the fallback.
 */
export function collectStaleMarketEventIds(records: unknown[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const rec of Array.isArray(records) ? records : []) {
    const r = rec as any;
    if (!r || r.tool !== 'get_market_movement' || !r.eventId) continue;
    if (r.line_stale === true || r.consensus_stale === true) ids.add(String(r.eventId));
  }
  return ids;
}

export function parseStaleMarketEventIds(text: string): Set<string> {
  const ids = new Set<string>();
  if (!text) return ids;
  const re = /\[MARKET MOVEMENT:\s*([^\s|\]]+)[^\]]*\]\s*STALE\b/gi;
  for (const match of text.matchAll(re)) {
    const id = (match[1] || '').trim();
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Deterministically audits proposed picks and rationales for contra-steam misreads,
 * symmetric/disadvantaged-injury misreads, COMPACT SLATE `model_signal` misreads,
 * and picks priced off a stale market snapshot.
 */
export function auditCriticPremiseContradictions(
  proposal: any,
  evidenceText: string,
  slateText: string = '',
  options?: {
    headers?: GameHeader[];
    skipRowSideCheck?: boolean;
    riskProfile?: string;
    allowParlay?: boolean;
    task?: string;
    staleMarketEventIds?: Iterable<string>;
  }
): GroundingAuditResult {
  if (!proposal) return { pass: true, violations: [], flags: [] };

  const headers = options?.headers && options.headers.length > 0
    ? options.headers
    : parseGameHeaders(slateText);
  const rowMap = extractRowOptions([slateText], headers);
  const modelSignals = parseCompactSlateModelSignals(slateText, headers);
  const successfulEvidence = extractSuccessfulEvidenceText(evidenceText);
  const staleMarketEventIds = parseStaleMarketEventIds(evidenceText);
  for (const id of options?.staleMarketEventIds ?? []) {
    if (id) staleMarketEventIds.add(String(id));
  }
  if (!successfulEvidence && rowMap.size === 0 && headers.length === 0 && modelSignals.size === 0 && staleMarketEventIds.size === 0) {
    return { pass: true, violations: [], flags: [] };
  }

  const rawProposalText = typeof proposal === 'string' ? proposal : JSON.stringify(proposal);
  const hasSportsSignal =
    headers.length > 0 ||
    SPORTS_CONTEXT_REGEX.test(rawProposalText) ||
    SPORTS_CONTEXT_REGEX.test(slateText || '') ||
    Boolean(successfulEvidence);

  const allInjuries = successfulEvidence ? extractAuthoritativeInjuries(successfulEvidence, slateText) : [];
  const outInjuries = allInjuries.filter(inj => /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status));
  const candidates = buildTeamDescriptors(headers, outInjuries, hasSportsSignal);

  const steamEntries = successfulEvidence ? parseSteamEntriesFromEvidence(successfulEvidence, headers, candidates) : [];
  const injuryBalances = successfulEvidence ? parseInjuryBalanceFromEvidence(successfulEvidence, headers, allInjuries, candidates) : new Map();
  // The same-game side/signal guard can also read the full-board dossier (Steam/Health Balance)
  // when tool evidence does not repeat those lines, so classic and scorecard paths share one rule.
  const sideSignalEvidence = [successfulEvidence, slateText].filter(Boolean).join('\n');
  const sideSignalInjuries = sideSignalEvidence ? extractAuthoritativeInjuries(sideSignalEvidence, slateText) : [];
  const sideSignalCandidates =
    sideSignalInjuries.length !== allInjuries.length
      ? buildTeamDescriptors(headers, sideSignalInjuries.filter(inj => /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status)), hasSportsSignal)
      : candidates;
  const sideSteamEntries = sideSignalEvidence ? parseSteamEntriesFromEvidence(sideSignalEvidence, headers, sideSignalCandidates) : [];
  const sideInjuryBalances = sideSignalEvidence
    ? parseInjuryBalanceFromEvidence(sideSignalEvidence, headers, sideSignalInjuries, sideSignalCandidates)
    : new Map();

  if (
    rowMap.size === 0 &&
    steamEntries.length === 0 &&
    injuryBalances.size === 0 &&
    sideSteamEntries.length === 0 &&
    sideInjuryBalances.size === 0 &&
    modelSignals.size === 0 &&
    staleMarketEventIds.size === 0
  ) {
    return { pass: true, violations: [], flags: [] };
  }

  const violations: string[] = [];
  const flags: string[] = [];
  const vetoedLegs: VetoedLegTarget[] = [];
  const vetoedClaims: string[] = [];

  const addFinding = (flag: string, msg: string, target: VetoedLegTarget | null, clause?: string) => {
    if (!flags.includes(flag)) flags.push(flag);
    if (!violations.includes(msg)) violations.push(msg);
    if (target) vetoedLegs.push(target);
    if (clause && !vetoedClaims.some(c => c.toLowerCase() === clause.toLowerCase())) {
      vetoedClaims.push(clause.slice(0, 140));
    }
  };

  const evaluateLeg = (
    pk: any,
    sideText: string,
    reasonTexts: string[],
    seatContextTexts: string[] = []
  ) => {
    // 0a. A stale market snapshot cannot price a bet: veto before any premise check.
    if (staleMarketEventIds.size > 0 && pk && typeof pk === 'object') {
      const rawId = (pk as any).eventId ?? (pk as any).event_id;
      const pkEventId = typeof rawId === 'string'
        ? rawId.trim()
        : (getEventIdForPick(pk, headers) || '');
      if (pkEventId && staleMarketEventIds.has(pkEventId)) {
        const msg = `stale_market_snapshot: Pick "${sideText || pkEventId}" (${pkEventId}) is priced off a market snapshot marked STALE (line or consensus older than the freshness limit).`;
        addFinding(
          'stale_market_snapshot',
          msg,
          buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg)
        );
        return;
      }
    }

    // 0. Deterministic row_side_mismatch pre-check BEFORE resolving rowEntry.eventId,
    // contra_steam_misread, symmetric_injury_misread, or duplicate_leg checks.
    const rowCheck = checkPickRowSideBinding(pk, rowMap);
    if (!rowCheck.valid && rowCheck.rowId) {
      if (options?.skipRowSideCheck) {
        // Already emitted canonically by auditMarketCoverageAndRowBinding — skip duplicate leg checks & duplicate message.
        return;
      }
      const msg = `row_side_mismatch: ${rowCheck.reason}`;
      addFinding(
        'row_side_mismatch',
        msg,
        {
          rowId: rowCheck.rowId,
          ...(rowCheck.rowEntry?.eventId ? { eventId: rowCheck.rowEntry.eventId } : {}),
          ...(rowCheck.rowEntry?.text ? { teamLabel: rowCheck.rowEntry.text } : {}),
          teamAliases: [],
          reason: msg.slice(0, 140)
        },
        rowCheck.reason
      );
      return;
    }

    const isOptimalParlayMode =
      String(options?.riskProfile || '').trim().toLowerCase() === 'optimal' ||
      options?.allowParlay === true ||
      (typeof options?.task === 'string' && /\boptimal\b/i.test(options.task));
    const combinedReasons = normalizeText(reasonTexts.filter(Boolean).join('. ')).trim();
    const combinedSeatContext = normalizeText(seatContextTexts.filter(Boolean).join('. ')).trim();
    const allowReasonlessSharpContraCheck = isOptimalParlayMode && steamEntries.length > 0;
    const hasSideSignals =
      sideSteamEntries.length > 0 || sideInjuryBalances.size > 0;
    if (
      (!combinedReasons && !combinedSeatContext && !allowReasonlessSharpContraCheck && !hasSideSignals) ||
      (steamEntries.length === 0 && injuryBalances.size === 0 && !hasSideSignals && modelSignals.size === 0)
    ) {
      return;
    }

    const rowMatch = sideText.match(/\b(R\d+)\b/i) || (typeof pk?.row === 'string' ? pk.row.match(/\b(R\d+)\b/i) : null);
    const rowId = rowMatch ? rowMatch[1].toUpperCase() : undefined;
    const rowEntry = rowId ? rowMap.get(rowId) : undefined;
    const fullPickText = [sideText, rowEntry?.text].filter(Boolean).join(' ');

    let eventId =
      (typeof pk === 'object' ? getEventIdForPick(pk, headers) : undefined) ||
      rowEntry?.eventId;
    if (!eventId) {
      const m = findTeamMentionsInText(fullPickText, candidates)[0]?.team;
      if (m && m.eventIds.length === 1) eventId = m.eventIds[0];
    }
    if (!eventId && headers.length === 1) eventId = headers[0]?.eventId;

    const header = eventId ? headers.find(h => h.eventId === eventId) : undefined;
    const eventCands = eventId
      ? candidates.filter(c => c.eventIds.length === 0 || c.eventIds.includes(eventId))
      : candidates;
    const pool = eventCands.length > 0 ? eventCands : candidates;
    const { pickedRole, pickedDesc, pickedTeamLabel, isTotal } = inferPickedRoleAndTeam(
      fullPickText,
      header,
      eventCands,
      candidates
    );

    const clauses = combinedReasons ? combinedReasons.split(/(?<=[.!?])\s+|\n+|;\s+/).map(c => c.trim()).filter(Boolean) : [];
    const pickDisplay = pickedTeamLabel || rowId || sideText || 'pick';

    // 0b. Same-game side/signal guard: a pick on the side the line moved against or
    // on the less-healthy team must state a concrete counter-reason (no bare exceptions).
    const sideSignalConflict = evaluateSideSignalConflict({
      pick: pk,
      rowId,
      eventId,
      header,
      fullPickText,
      pickedRole,
      pickedDesc,
      pickedTeamLabel,
      isTotal,
      steamEntries: sideSteamEntries,
      injuryBalance: eventId ? sideInjuryBalances.get(eventId) : undefined,
      reasonTexts,
      seatContextTexts: combinedSeatContext ? [combinedSeatContext] : [],
      headers,
      rowMap,
      candidates: pool,
    });
    for (const finding of sideSignalConflict.findings) {
      addFinding(
        finding.flag,
        finding.message,
        finding.vetoedLeg || buildVetoTargetFromPick(pk, headers, rowMap, candidates, finding.message),
        combinedReasons || finding.message
      );
    }

    // 1. Check contra-steam misread
    const relevantSteam = steamEntries.filter(se => {
      if (eventId && se.eventId && se.eventId !== eventId) return false;
      if (se.genericNeutral) return true;
      if (isTotal) return se.marketKind === 'total';
      if (se.marketKind === 'total') return false;
      if (/\bML\b/i.test(fullPickText) && steamEntries.some(x => x.eventId === se.eventId && x.marketKind === 'moneyline')) {
        return se.marketKind === 'moneyline';
      }
      if (/[+-]\d+(?:\.5)?/.test(fullPickText) && !/\bML\b/i.test(fullPickText) && steamEntries.some(x => x.eventId === se.eventId && x.marketKind === 'spread')) {
        return se.marketKind === 'spread';
      }
      return true;
    });

    const hasFavorableDirectionalSteam = relevantSteam.some(se =>
      isTotal
        ? (pickedRole === 'over' || pickedRole === 'under') && pickedRole === se.towardRole
        : Boolean(
            (pickedRole && se.towardRole && pickedRole === se.towardRole) ||
            (pickedDesc && se.towardDesc && pickedDesc.key === se.towardDesc.key)
          )
    );

    for (const se of relevantSteam) {
      const isPickingAgainst = isTotal
        ? (pickedRole === 'over' || pickedRole === 'under') && pickedRole === se.againstRole
        : Boolean(
            (pickedRole && se.againstRole && pickedRole === se.againstRole) ||
            (pickedDesc && se.againstDesc && pickedDesc.key === se.againstDesc.key)
          );
      if (!isPickingAgainst) continue;

      for (const clause of clauses) {
        if (!STEAM_TOPIC_REGEX.test(clause)) continue;
        if (CONTRA_STEAM_CONTRARIAN_REGEX.test(clause)) continue;
        if (!FAVORABLE_STEAM_CLAIM_REGEX.test(clause)) continue;

        const targetedMentions = findTeamMentionsInText(clause, pool).map(m => m.team);
        const towardDescForSteam = se.towardDesc;
        const explicitlyTargetsTowardSide = !isTotal && towardDescForSteam
          ? targetedMentions.some(t => t.key === towardDescForSteam.key) &&
            !(pickedDesc && targetedMentions.some(t => t.key === pickedDesc.key)) &&
            /\b(?:toward|towards|backs?|backing|supports?|supporting|favors?|favoring|on)\s+/i.test(clause)
          : false;
        const explicitlyTargetsAgainstTotal = isTotal && se.towardRole && new RegExp(`\\btoward\\s+${se.towardRole}\\b`, 'i').test(clause);

        if (explicitlyTargetsTowardSide || explicitlyTargetsAgainstTotal) continue;

        const msg = `contra_steam_misread: Pick "${pickDisplay}" is on the Steam: AGAINST side (${se.againstTeam || se.againstRole}), yet rationale claims favorable steam ("${clause}").`;
        addFinding(
          'contra_steam_misread',
          msg,
          buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
          clause
        );
      }

      // S1.2: Deterministic sharp contra-steam guard in optimal / parlay mode even when the proposer omits steam.
      if (isOptimalParlayMode && !isTotal) {
        const isSharpMlShift = typeof se.impliedShiftPp === 'number' && se.impliedShiftPp >= 2.5;
        const isSharpSpreadShift = typeof se.spreadShiftPts === 'number' && se.spreadShiftPts >= 1.0;
        if (isSharpMlShift || isSharpSpreadShift) {
          const actualModelSig = eventId ? (modelSignals.get(eventId) ?? 'none') : 'none';
          const modelFavorsPick =
            (pickedRole === 'home' && actualModelSig === 'lean_home') ||
            (pickedRole === 'away' && actualModelSig === 'lean_away');
          if (!modelFavorsPick) {
            const shiftDesc = isSharpMlShift && se.impliedShiftPp !== undefined
              ? `+${se.impliedShiftPp.toFixed(1)}pp implied ML shift`
              : se.spreadShiftPts !== undefined
                ? `${se.spreadShiftPts.toFixed(1)}pt spread move`
                : '';
            const msg = `sharp_contra_steam: Pick "${pickDisplay}" in optimal mode is on the Steam: AGAINST side (${se.againstTeam || se.againstRole}, ${shiftDesc}) without model_signal support (${actualModelSig}).`;
            addFinding(
              'sharp_contra_steam',
              msg,
              buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg)
            );
          }
        }
      }
    }

    // 1b. Check fabricated steam implied-probability shift percentages (e.g. "11% shift" when dossier shows +3.6pp implied)
    const steamWithImplied = relevantSteam.find(se => typeof se.impliedShiftPp === 'number');
    if (steamWithImplied && steamWithImplied.impliedShiftPp !== undefined) {
      for (const clause of clauses) {
        const fab = findFabricatedSteamShiftInClause(clause, steamWithImplied.impliedShiftPp);
        if (fab) {
          const msg = `fabricated_steam_shift: Pick "${pickDisplay}" claims "${fab.rawClaim}" steam shift, whereas dossier reports +${steamWithImplied.impliedShiftPp.toFixed(1)}pp implied.`;
          addFinding(
            'fabricated_steam_shift',
            msg,
            buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
            clause
          );
        }
      }
    }

    // 1c/1d. Neutral-steam hallucination & taxed late-steam chase guards
    {
      const isDirectionalSteamClause = (clause: string): boolean =>
        STEAM_TOPIC_REGEX.test(clause) &&
        !CONTRA_STEAM_CONTRARIAN_REGEX.test(clause) &&
        !STEAM_NEGATED_OR_NEUTRAL_REGEX.test(clause) &&
        (DIRECTIONAL_OR_SHARP_STEAM_CLAIM_REGEX.test(clause) || FAVORABLE_STEAM_CLAIM_REGEX.test(clause));

      const directionalSteamClauses = clauses.filter(isDirectionalSteamClause);

      let seatNeutralSteamClause: string | undefined;
      if (directionalSteamClauses.length === 0 && combinedSeatContext) {
        const seatClauses = splitMultiLegSeatContext(combinedSeatContext, candidates);
        seatNeutralSteamClause = seatClauses.find((sc) => {
          if (!isDirectionalSteamClause(sc)) return false;
          const scRowIds = Array.from(new Set((sc.match(/\bR\d+\b/gi) || []).map(r => r.toUpperCase())));
          const scTeams = findTeamMentionsInText(sc, candidates);
          const scHasExplicitTargets = scRowIds.length > 0 || scTeams.length > 0;
          const legIsTargeted =
            (rowId && scRowIds.includes(rowId)) ||
            (eventId && sc.toLowerCase().includes(eventId.toLowerCase())) ||
            (pickedDesc && scTeams.some(m => m.team.key === pickedDesc.key));
          const isUnattributedBlanket =
            !scHasExplicitTargets &&
            !STEAM_NEGATED_OR_NEUTRAL_REGEX.test(combinedReasons) &&
            BLANKET_MULTI_LEG_SUBJECT_REGEX.test(sc);
          return Boolean(legIsTargeted || isUnattributedBlanket);
        });
      }

      if ((directionalSteamClauses.length > 0 || seatNeutralSteamClause) && relevantSteam.length > 0) {
        const hasDirectionalForPickMarket = relevantSteam.some((se) => !se.isNeutral);
        const hasNeutralForPickMarket = relevantSteam.some((se) => se.isNeutral === true);

        if (hasNeutralForPickMarket && !hasDirectionalForPickMarket) {
          const offClause = directionalSteamClauses[0] || seatNeutralSteamClause || '';
          const msg = `neutral_steam_misread: Pick "${pickDisplay}" (${rowId || eventId || 'leg'}) claims directional/favorable steam ("${offClause}"), but get_market_movement reports Steam: neutral (0 pts).`;
          addFinding(
            'neutral_steam_misread',
            msg,
            buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
            offClause
          );
        }

        if (directionalSteamClauses.length > 0 && rowEntry?.priceTier === 'taxed') {
          const largeCompletedMove = relevantSteam.find((se) => {
            if (se.isNeutral) return false;
            const shiftPts =
              se.marketKind === 'total'
                ? se.totalShiftPts
                : (se.marketKind === 'spread' ? se.spreadShiftPts : undefined);
            return typeof shiftPts === 'number' && shiftPts >= 1.0;
          });
          if (largeCompletedMove) {
            const actualSigForTaxed: ParsedModelSignal = eventId ? (modelSignals.get(eventId) || 'none') : 'none';
            const hasAlignedModelSig =
              (pickedRole === 'home' && actualSigForTaxed === 'lean_home') ||
              (pickedRole === 'away' && actualSigForTaxed === 'lean_away');
            const hasFormOrRestEdge =
              /\b(?:form|net\s*margin|margin|l5|record|rest|b2b|diff|rating|srs|netrtg|ppg|offensive|defensive)\b/i.test(combinedReasons);
            const injBalForTaxed = eventId ? injuryBalances.get(eventId) : undefined;
            const hasHealthEdge = Boolean(
              injBalForTaxed &&
              ((pickedRole === 'home' && (injBalForTaxed.healthBalance === 'home_advantage' || injBalForTaxed.healthBalance === 'conditional_home_advantage')) ||
                (pickedRole === 'away' && (injBalForTaxed.healthBalance === 'away_advantage' || injBalForTaxed.healthBalance === 'conditional_away_advantage'))) &&
              HEALTH_ADVANTAGE_CLAIM_REGEX.test(combinedReasons)
            );
            const hasVerifiedAnchorConfluence =
              /\[VERIFIED ANCHOR\]/i.test(`${combinedReasons}\n${slateText || ''}`) &&
              ((rowId && new RegExp(`\\[VERIFIED ANCHOR\\][^\\n]*\\b${escapeRegex(rowId)}\\b`, 'i').test(`${combinedReasons}\n${slateText || ''}`)) ||
                (eventId && new RegExp(`\\[VERIFIED ANCHOR\\][^\\n]*\\b${escapeRegex(eventId)}\\b`, 'i').test(`${combinedReasons}\n${slateText || ''}`)) ||
                (pickedDesc && `${combinedReasons}\n${slateText || ''}`.split(/\r?\n/).some(ln => /\[VERIFIED ANCHOR\]/i.test(ln) && findTeamMentionsInText(ln, pool).some(m => m.team.key === pickedDesc.key))));
            const nonSteamPillarCount =
              (hasFormOrRestEdge ? 1 : 0) +
              (hasAlignedModelSig ? 1 : 0) +
              (hasHealthEdge ? 1 : 0);

            if (nonSteamPillarCount < 2 && !hasVerifiedAnchorConfluence) {
              const shiftVal =
                largeCompletedMove.marketKind === 'total'
                  ? largeCompletedMove.totalShiftPts
                  : largeCompletedMove.spreadShiftPts;
              // The `find` above only matches entries whose own market kind carries a numeric shift.
              if (shiftVal !== undefined) {
                const offClause = directionalSteamClauses[0];
                const msg = `taxed_late_steam_chase: Pick "${pickDisplay}" (${rowId || eventId || 'leg'}) is tagged price=taxed and claims favorable steam ("${offClause}") after an already-completed ${shiftVal.toFixed(1)} pt move.`;
                addFinding(
                  'taxed_late_steam_chase',
                  msg,
                  buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
                  offClause
                );
              }
            }
          }
        }
      }
    }

    // 2. Check symmetric / disadvantaged injury misread (per-pick rationale AND seat-level blanket/targeted analysis)
    const injBal = eventId ? injuryBalances.get(eventId) : undefined;
    if (injBal && (pickedRole === 'home' || pickedRole === 'away')) {
      const isSymmetric = injBal.healthBalance === 'symmetric';
      const isDisadvantaged =
        (pickedRole === 'home' && (injBal.healthBalance === 'away_advantage' || injBal.healthBalance === 'conditional_away_advantage')) ||
        (pickedRole === 'away' && (injBal.healthBalance === 'home_advantage' || injBal.healthBalance === 'conditional_home_advantage'));
      const isUncertainQ = injBal.healthBalance === 'uncertain_questionable';
      const actualModelSignalForHealth: ParsedModelSignal = eventId ? (modelSignals.get(eventId) || 'none') : 'none';
      const hasAlignedModelSignal =
        (pickedRole === 'home' && actualModelSignalForHealth === 'lean_home') ||
        (pickedRole === 'away' && actualModelSignalForHealth === 'lean_away');

      if (isSymmetric || isDisadvantaged || isUncertainQ) {
        const pickedOut = pickedRole === 'home' ? injBal.homeOut : injBal.awayOut;
        const oppOut = pickedRole === 'home' ? injBal.awayOut : injBal.homeOut;
        const oppHeaderName = pickedRole === 'home' ? (header?.away || injBal.awayTeam || '') : (header?.home || injBal.homeTeam || '');
        const oppHeaderEntry = oppHeaderName ? matchTeamByLabel(oppHeaderName) : undefined;
        const oppDesc = oppHeaderName
          ? findTeamMentionsInText(oppHeaderName, pool)[0]?.team || (oppHeaderEntry ? descriptorFromEntry(oppHeaderEntry) : undefined)
          : undefined;

        const injurySubClauses = combinedReasons
          ? combinedReasons
              .split(/(?<=[.!?])\s+|\n+|;\s+|,\s+(?:and|but|while|whereas|with)\s+|\s+\b(?:but|while|whereas)\b\s+|\s+\band\b\s+(?=[A-Z][^.!?\n;]*\b(?:missing|out|injured|depleted|decimated|shorthanded|short-?handed|without|scratches)\b)/i)
              .map(c => c.trim())
              .filter(Boolean)
          : [];

        const wholeTextHasBalancedAck =
          HEALTH_BALANCED_ACK_REGEX.test(combinedReasons) ||
          (pickedDesc !== undefined &&
            injurySubClauses.some(
              c =>
                DEPLETION_MENTION_REGEX.test(c) &&
                findTeamMentionsInText(c, pool).some(m => m.team.key === pickedDesc.key)
            ));

        let flaggedInjuryMisreadForLeg = false;
        const flagInjuryMisread = (msg: string, offendingClause: string) => {
          flaggedInjuryMisreadForLeg = true;
          addFinding(
            'symmetric_injury_misread',
            msg,
            buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
            offendingClause
          );
        };

        for (const subClause of injurySubClauses) {
          if (GENERIC_PILLAR_FRAMEWORK_REGEX.test(subClause)) continue;
          const hasBalancedOrDisclaimer =
            HEALTH_BALANCED_ACK_REGEX.test(subClause) ||
            HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(subClause);
          if ((HEALTH_ADVANTAGE_CLAIM_REGEX.test(subClause) || (isUncertainQ && UNCERTAIN_Q_HEALTH_CLAIM_REGEX.test(subClause))) && !hasBalancedOrDisclaimer) {
            const msg = `symmetric_injury_misread: Pick "${pickDisplay}" claims an injury/health advantage when Health Balance is ${injBal.healthBalance} (${injBal.homeTeam || 'Home'} ${injBal.homeOut} OUT/${injBal.homeQ} Q vs ${injBal.awayTeam || 'Away'} ${injBal.awayOut} OUT/${injBal.awayQ} Q).`;
            flagInjuryMisread(msg, subClause);
            continue;
          }

          if (
            !hasFavorableDirectionalSteam &&
            !hasAlignedModelSignal &&
            BLANKET_TWO_PILLAR_CLAIM_REGEX.test(subClause) &&
            !/\bmodel[_\s-]?signal\b/i.test(subClause) &&
            !hasBalancedOrDisclaimer
          ) {
            const msg = `symmetric_injury_misread: Pick "${pickDisplay}" claims 2-pillar support without favorable directional steam when Health Balance is ${injBal.healthBalance} (${injBal.homeTeam || 'Home'} ${injBal.homeOut} OUT/${injBal.homeQ} Q vs ${injBal.awayTeam || 'Away'} ${injBal.awayOut} OUT/${injBal.awayQ} Q).`;
            flagInjuryMisread(msg, subClause);
            continue;
          }

          if ((isSymmetric && pickedOut >= 2 && oppOut > 0) || isDisadvantaged) {
            if (!wholeTextHasBalancedAck && !hasBalancedOrDisclaimer && DEPLETION_MENTION_REGEX.test(subClause)) {
              const clauseMentions = findTeamMentionsInText(subClause, pool).map(m => m.team);
              const mentionsOpp = oppDesc ? clauseMentions.some(t => t.key === oppDesc.key) : false;
              const mentionsPicked = pickedDesc ? clauseMentions.some(t => t.key === pickedDesc.key) : false;
              if (mentionsOpp && !mentionsPicked) {
                const msg = `symmetric_injury_misread: Pick "${pickDisplay}" cites opponent injury depletion without acknowledging symmetric/greater injuries (${pickedOut} OUT vs opp ${oppOut} OUT, Health Balance: ${injBal.healthBalance}).`;
                flagInjuryMisread(msg, subClause);
              }
            }
          }
        }

        // S1: Also inspect seat-level analysis/summary for blanket multi-leg health/pillar claims
        // or targeted health claims mentioning THIS specific pick, without bleeding across other legs.
        if (!flaggedInjuryMisreadForLeg && combinedSeatContext) {
          const seatClauses = splitMultiLegSeatContext(combinedSeatContext, candidates);

          const extractClauseRowIds = (clause: string): string[] => {
            const matches = clause.match(/\bR\d+\b/gi) || [];
            return Array.from(new Set(matches.map(r => r.toUpperCase())));
          };

          const targetsLeg = (clause: string, scRowIds: string[], scTeams: Array<{ team: TeamDescriptor }>): boolean => {
            if (rowId && scRowIds.includes(rowId)) return true;
            if (pickedDesc && scTeams.some(m => m.team.key === pickedDesc.key)) return true;
            return false;
          };

          const legDisclaimsHealth =
            HEALTH_BALANCED_ACK_REGEX.test(combinedReasons) ||
            (HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(combinedReasons) &&
              /\b(?:health|injur(?:y|ies)|roster|availability)\b/i.test(combinedReasons)) ||
            seatClauses.some(sc => {
              const scRowIds = extractClauseRowIds(sc);
              const scTeams = findTeamMentionsInText(sc, candidates);
              return (
                targetsLeg(sc, scRowIds, scTeams) &&
                (HEALTH_BALANCED_ACK_REGEX.test(sc) ||
                  (HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(sc) &&
                    /\b(?:health|injur(?:y|ies)|roster|availability)\b/i.test(sc)))
              );
            });

          const localClaimMatchesThisLeg = (clause: string, claimRegex: RegExp): boolean => {
            const subClauses = clause
              .split(/,\s*|\s+\b(?:but|while|whereas)\b\s+|\s+\band\b\s+(?=[^,;]*?(?:\bR\d+\b|\b(?:ML|spread|over|under|has|have|holds?|carries|enjoys|claims|backs?|edge|advantage|pillar)\b))/i)
              .map(s => s.trim())
              .filter(Boolean);
            if (subClauses.length <= 1) return true;

            for (let idx = 0; idx < subClauses.length; idx++) {
              const sub = subClauses[idx];
              if (!sub) continue;
              if (!claimRegex.test(sub)) continue;
              if (
                HEALTH_BALANCED_ACK_REGEX.test(sub) ||
                HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(sub) ||
                GENERIC_PILLAR_FRAMEWORK_REGEX.test(sub)
              ) {
                continue;
              }
              const subRowIds = extractClauseRowIds(sub);
              const subTeams = findTeamMentionsInText(sub, candidates);
              const subHasTargets = subRowIds.length > 0 || subTeams.length > 0;
              if (!subHasTargets) {
                // Predicate-only sub-clause inherits nearest preceding subject sub-clause(s)
                if (idx > 0) {
                  const prev = subClauses[idx - 1] ?? '';
                  const prevRowIds = extractClauseRowIds(prev);
                  const prevTeams = findTeamMentionsInText(prev, candidates);
                  if (prevRowIds.length > 0 || prevTeams.length > 0) {
                    if (targetsLeg(prev, prevRowIds, prevTeams)) return true;
                    continue;
                  }
                }
                return true;
              }
              if (targetsLeg(sub, subRowIds, subTeams)) return true;
              // Allow shared compound subject ("TeamA and TeamB both hold asymmetric health")
              // only when preceding sub-clause was a bare team label without its own rationale/predicate.
              if (idx > 0) {
                const prev = subClauses[idx - 1] ?? '';
                const prevRowIds = extractClauseRowIds(prev);
                const prevTeams = findTeamMentionsInText(prev, candidates);
                const prevHasOwnPredicateOrReason =
                  /[():]/.test(prev) ||
                  /\b(?:form|steam|diff|margin|edge|l5|pf|pa|model|line|move|record|streak|rest|is|are|has|have|backs?|relies|carries|holds?|leans?|fits?|grades?|scores?)\b/i.test(prev);
                if (!prevHasOwnPredicateOrReason && targetsLeg(prev, prevRowIds, prevTeams)) {
                  return true;
                }
              }
            }
            return false;
          };

          for (const sc of seatClauses) {
            if (
              HEALTH_BALANCED_ACK_REGEX.test(sc) ||
              HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(sc) ||
              GENERIC_PILLAR_FRAMEWORK_REGEX.test(sc)
            ) continue;
            const scRowIds = extractClauseRowIds(sc);
            const scTeams = findTeamMentionsInText(sc, candidates);
            const scHasExplicitTargets = scRowIds.length > 0 || scTeams.length > 0;
            // Only apply blanket multi-leg phrasing ("Each leg...", "All three legs...") to an unmentioned leg
            // when the clause names NO specific team/rowId; otherwise scope strictly per named team/rowId.
            const isUnattributedBlanket = !scHasExplicitTargets && !legDisclaimsHealth && BLANKET_MULTI_LEG_SUBJECT_REGEX.test(sc);
            const legIsTargeted = targetsLeg(sc, scRowIds, scTeams);
            if (!isUnattributedBlanket && !legIsTargeted) continue;

            if (
              (HEALTH_ADVANTAGE_CLAIM_REGEX.test(sc) || (isUncertainQ && UNCERTAIN_Q_HEALTH_CLAIM_REGEX.test(sc))) &&
              (!legIsTargeted || localClaimMatchesThisLeg(sc, HEALTH_ADVANTAGE_CLAIM_REGEX) || (isUncertainQ && localClaimMatchesThisLeg(sc, UNCERTAIN_Q_HEALTH_CLAIM_REGEX)))
            ) {
              const msg = `symmetric_injury_misread: Pick "${pickDisplay}" is covered by seat analysis health-advantage claim ("${sc.slice(0, 120)}") when Health Balance is ${injBal.healthBalance} (${injBal.homeTeam || 'Home'} ${injBal.homeOut} OUT/${injBal.homeQ} Q vs ${injBal.awayTeam || 'Away'} ${injBal.awayOut} OUT/${injBal.awayQ} Q).`;
              flagInjuryMisread(msg, sc);
              break;
            }

            if (
              !hasFavorableDirectionalSteam &&
              !hasAlignedModelSignal &&
              BLANKET_TWO_PILLAR_CLAIM_REGEX.test(sc) &&
              !/\bmodel[_\s-]?signal\b/i.test(sc) &&
              (!legIsTargeted || localClaimMatchesThisLeg(sc, BLANKET_TWO_PILLAR_CLAIM_REGEX))
            ) {
              const msg = `symmetric_injury_misread: Pick "${pickDisplay}" is covered by seat analysis 2-pillar claim ("${sc.slice(0, 120)}") with neutral/non-favorable steam when Health Balance is ${injBal.healthBalance} (${injBal.homeTeam || 'Home'} ${injBal.homeOut} OUT/${injBal.homeQ} Q vs ${injBal.awayTeam || 'Away'} ${injBal.awayOut} OUT/${injBal.awayQ} Q).`;
              flagInjuryMisread(msg, sc);
              break;
            }
          }
        }
      }
    }

    // 3. Deterministic model_signal_misread check against COMPACT SLATE tags
    if (eventId && modelSignals.has(eventId)) {
      const actualSignal: ParsedModelSignal = modelSignals.get(eventId) || 'none';
      const checkModelSignalClause = (clause: string, sourceLabel: string): boolean => {
        if (!clause) return false;
        if (MODEL_SIGNAL_NEGATED_REGEX.test(clause)) return false;

        const dirMatch = clause.match(MODEL_SIGNAL_EXPLICIT_DIR_REGEX);
        const mentionsModelSignal = MODEL_SIGNAL_SUPPORT_REGEX.test(clause);
        if (GENERIC_PILLAR_FRAMEWORK_REGEX.test(clause) && !dirMatch) return false;
        if (!dirMatch && !mentionsModelSignal) return false;

        const explicitDir = dirMatch
          ? (rxGroup(dirMatch, 1).toLowerCase().includes('home') ? 'lean_home' : 'lean_away')
          : null;

        // If the slate has no directional model_signal (none or neutral), any positive claim of
        // model_signal / lean_home / lean_away support is a misread.
        if (actualSignal === 'none' || actualSignal === 'neutral') {
          const msg = `model_signal_misread: Pick "${pickDisplay}" (${eventId}) ${sourceLabel} claims "${explicitDir || 'model_signal'}" support, but COMPACT SLATE has model_signal=${actualSignal}.`;
          addFinding(
            'model_signal_misread',
            msg,
            buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
            clause
          );
          return true;
        }

        // If the clause explicitly names lean_home / lean_away and it disagrees with the slate tag.
        if (explicitDir && explicitDir !== actualSignal) {
          const msg = `model_signal_misread: Pick "${pickDisplay}" (${eventId}) ${sourceLabel} claims "${explicitDir}", but COMPACT SLATE has model_signal=${actualSignal}.`;
          addFinding(
            'model_signal_misread',
            msg,
            buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
            clause
          );
          return true;
        }

        // If the pick is on the opposite side of the slate's directional model_signal (e.g., picking home on lean_away).
        const isOppositeSide =
          (pickedRole === 'home' && actualSignal === 'lean_away') ||
          (pickedRole === 'away' && actualSignal === 'lean_home');
        if (isOppositeSide) {
          const msg = `model_signal_misread: Pick "${pickDisplay}" (${eventId}, ${pickedRole} side) ${sourceLabel} claims model_signal support, but COMPACT SLATE leans opposite (${actualSignal}).`;
          addFinding(
            'model_signal_misread',
            msg,
            buildVetoTargetFromPick(pk, headers, rowMap, candidates, msg),
            clause
          );
          return true;
        }

        return false;
      };

      let flaggedModelSignal = false;
      for (const clause of clauses) {
        if (checkModelSignalClause(clause, 'rationale')) {
          flaggedModelSignal = true;
          break;
        }
      }

      if (!flaggedModelSignal && combinedSeatContext) {
        const seatClauses = combinedSeatContext
          .split(/(?<=[.!?])\s+|\n+|;\s+|,\s+(?:and|but|while|whereas)\s+|\s+\b(?:and|while|whereas)\b\s+(?=(?:[Tt]he\s+)?(?:[Rr]\d+\b|[A-Z][A-Za-z0-9'.-]+))|,\s*(?=(?:[Tt]he\s+)?(?:[Rr]\d+\b|[A-Z][A-Za-z0-9'.-]+))/)
          .map(c => c.trim())
          .filter(Boolean);
        const clauseTargetsLegForSignal = (clause: string): boolean => {
          if (rowId && new RegExp(`\\b${escapeRegex(rowId)}\\b`, 'i').test(clause)) return true;
          if (eventId && clause.toLowerCase().includes(eventId.toLowerCase())) return true;
          if (pickedDesc && findTeamMentionsInText(clause, pool).some(m => m.team.key === pickedDesc.key)) {
            return true;
          }
          return false;
        };
        for (const sc of seatClauses) {
          if (GENERIC_PILLAR_FRAMEWORK_REGEX.test(sc)) continue;
          if (!clauseTargetsLegForSignal(sc)) continue;
          if (checkModelSignalClause(sc, 'seat analysis')) {
            break;
          }
        }
      }
    }
  };

  if (typeof proposal === 'object') {
    const topSeatContext = [
      typeof proposal.analysis === 'string' ? proposal.analysis : '',
      typeof proposal.summary === 'string' ? proposal.summary : ''
    ].filter(Boolean);

    const evaluatedPickRefs = new Set<any>();

    const evalPickList = (picksArr: any[], seatContext: string[]) => {
      for (const pk of picksArr) {
        if (!pk) continue;
        if (typeof pk === 'object') evaluatedPickRefs.add(pk);
        if (typeof pk === 'string') {
          evaluateLeg(pk, pk, [pk], seatContext);
          continue;
        }
        if (typeof pk !== 'object') continue;
        const sideText = [pk.row, pk.id, pk.side, pk.pick, pk.selection, pk.team, pk.matchup]
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .join(' ');
        const rTexts = [
          pk.reason,
          pk.rationale,
          pk.edge,
          pk.note,
          pk.description,
          pk.claim,
          pk.summary,
          ...(Array.isArray(pk.reasons) ? pk.reasons : [])
        ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
        evaluateLeg(pk, sideText, rTexts, seatContext);
      }
    };

    if (Array.isArray(proposal.seatReports) && proposal.seatReports.length > 0) {
      for (const sr of proposal.seatReports) {
        if (!sr || typeof sr !== 'object' || !Array.isArray(sr.picks)) continue;
        const seatCtx = [
          typeof sr.analysis === 'string' ? sr.analysis : '',
          typeof sr.summary === 'string' ? sr.summary : ''
        ].filter(Boolean);
        evalPickList(sr.picks, seatCtx);
      }
    }

    if (Array.isArray(proposal.picks)) {
      const remainingPicks = proposal.picks.filter((pk: any) => !(pk && typeof pk === 'object' && evaluatedPickRefs.has(pk)));
      if (remainingPicks.length > 0) {
        evalPickList(remainingPicks, topSeatContext);
      }
    }
    if (Array.isArray(proposal.scorecards)) {
      for (const sc of proposal.scorecards) {
        if (!sc || typeof sc !== 'object') continue;
        const sideText = [sc.row, sc.pick, sc.side, sc.team].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join(' ');
        const rTexts = [
          sc.note,
          sc.reason,
          sc.summary,
          ...(Array.isArray(sc.reasons) ? sc.reasons : [])
        ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
        evaluateLeg(sc, sideText, rTexts, topSeatContext);
      }
    }
    if (proposal.scorecard && typeof proposal.scorecard === 'object') {
      const sc = proposal.scorecard;
      const sideText = [sc.row, sc.pick, sc.side, sc.team].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join(' ');
      const rTexts = [sc.note, sc.reason, sc.summary].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      evaluateLeg(sc, sideText, rTexts, topSeatContext);
    }
  }

  const mergedLegs = mergeVetoedLegTargets(vetoedLegs);
  const mergedClaims = mergeVetoedClaims(vetoedClaims);

  if (violations.length > 0) {
    return {
      pass: false,
      violations,
      flags,
      feedback: `Veto (PREMISE): ${violations.join(' ')}`,
      ...(mergedLegs.length > 0 ? { vetoedLegs: mergedLegs } : {}),
      ...(mergedClaims.length > 0 ? { vetoedClaims: mergedClaims } : {})
    };
  }

  return { pass: true, violations: [], flags: [] };
}
