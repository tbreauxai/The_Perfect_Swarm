import type { MorningArgument, MorningJudgeOutput, SlateGame } from './types.ts';
import type { JudgmentV2 } from './judgment.ts';
import {
  JUDGMENT_MARGIN_LIMITS,
  JUDGMENT_TOTAL_RANGES,
  deriveJudgmentV2Picks,
  judgmentLeanBand
} from './judgment.ts';
import { JUDGE_TOTAL_RANGES, areTeamsEqual } from './judgePrompt.ts';
import {
  FACTOR_EVIDENCE_KINDS,
  FACTOR_MAX_PER_JUDGMENT,
  REGISTRY_IDS
} from './factorIds.ts';
import type { UniversalDataFrame } from '../engine/universalNormalizer.ts';
import { verifyUniversalFacts } from '../engine/universalFactVerifier.ts';
import {
  auditClaimGrounding,
  buildTeamDescriptors,
  extractSuccessfulEvidenceText,
  findTeamMentionsInText
} from '../tools/claimGrounding.ts';
import { auditPullBeforePass } from '../tools/pullBeforePass.ts';
import { auditInjuryAttribution, extractAuthoritativeInjuries } from '../tools/injuryAttribution.ts';
import { findUnconfirmedCitedPlayersInClause } from '../tools/criticEvidence.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';

/** Default-off flag for deterministic morning judge output verification. */
export const MORNING_JUDGE_VERIFY_OUTPUT_ENV = 'MORNING_JUDGE_VERIFY_OUTPUT';

/** Warn when the projection is this far from the posted line. Existing parser caps still bound acceptance. */
export const MORNING_JUDGE_MARKET_WARN_SPREAD = 6;
export const MORNING_JUDGE_MARKET_WARN_TOTAL = 7;

export function isMorningJudgeVerificationEnabled(
  env?: Record<string, string | undefined>
): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const value = String(e?.[MORNING_JUDGE_VERIFY_OUTPUT_ENV] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

export interface MorningJudgeVerificationSummary {
  status: 'passed' | 'repaired' | 'rejected';
  checked: number;
  unsupported: number;
  stripped: number;
  structuralFailures: number;
  marketWarnings: number;
}

export interface VerifyMorningJudgeOutputInput {
  judgment: MorningJudgeOutput | JudgmentV2 | Record<string, any>;
  game: SlateGame;
  v2?: boolean;
  pregameBlock?: string;
  workflowResult?: unknown;
  /** Test/debug escape hatch: extra supplied game/tool evidence. */
  evidenceText?: string;
}

export type VerifyMorningJudgeOutputResult =
  | {
      ok: true;
      judgment: MorningJudgeOutput | JudgmentV2;
      verification: MorningJudgeVerificationSummary;
      warnings: string[];
    }
  | {
      ok: false;
      error: string;
      verification: MorningJudgeVerificationSummary;
      warnings: string[];
    };

interface ClaimContext {
  eventId: string;
  slateText: string;
  evidenceText: string;
  successfulEvidence: string;
  headers: ReturnType<typeof parseGameHeaders>;
  supportedTeamKeys: Set<string>;
  allTeamDescriptors: ReturnType<typeof buildTeamDescriptors>;
  injuries: ReturnType<typeof extractAuthoritativeInjuries>;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function signedLine(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function normalizeSport(sport: unknown): string {
  return String(sport ?? '').trim().toLowerCase();
}

function getTotalRange(sport: unknown): { min: number; max: number } | undefined {
  const key = normalizeSport(sport);
  return JUDGMENT_TOTAL_RANGES[key] ?? JUDGE_TOTAL_RANGES[key];
}

function getMarginLimit(sport: unknown): number | undefined {
  return JUDGMENT_MARGIN_LIMITS[normalizeSport(sport)];
}

/** Builds the board/header lines helpers understand for the one game under judgment. */
export function buildMorningJudgeContext(game: SlateGame): {
  slateText: string;
  evidenceText: string;
} {
  const o = game.oddsSnapshot;
  const away = game.awayTeam;
  const home = game.homeTeam;
  const options: string[] = [];
  if (o?.spread != null && Number.isFinite(Number(o.spread))) {
    const spread = Number(o.spread);
    options.push(`${home} ${signedLine(spread)}`, `${away} ${signedLine(-spread)}`);
  }
  if (o?.overUnder != null && Number.isFinite(Number(o.overUnder))) {
    options.push(`O/U ${o.overUnder}`);
  }
  if (o?.homeMoneyLine != null && Number.isFinite(Number(o.homeMoneyLine))) {
    options.push(`${home} ML ${o.homeMoneyLine}`);
  }
  if (o?.awayMoneyLine != null && Number.isFinite(Number(o.awayMoneyLine))) {
    options.push(`${away} ML ${o.awayMoneyLine}`);
  }

  const slateText = [
    `event_id=${game.eventId}`,
    `sport=${game.sport}`,
    `${away} @ ${home}`,
    `commence=${game.commenceTime}`,
    ...(options.length > 0 ? [`options: ${options.join(', ')}`] : [])
  ].join(' | ');

  const evidenceText = [
    `EVENT ${game.eventId} ${away} @ ${home}`,
    slateText,
    `BOARD: sport=${game.sport} | league=${game.league} | home=${home} | away=${away} | spread_home=${o?.spread ?? 'N/A'} | spread_away=${o?.spread != null && Number.isFinite(Number(o.spread)) ? -Number(o.spread) : 'N/A'} | total=${o?.overUnder ?? 'N/A'} | ml_home=${o?.homeMoneyLine ?? 'N/A'} | ml_away=${o?.awayMoneyLine ?? 'N/A'} | details=${o?.details ?? 'N/A'}`,
    `GAME_CONTEXT: ${safeJson({
      eventId: game.eventId,
      sport: game.sport,
      league: game.league,
      homeTeam: game.homeTeam,
      awayTeam: game.awayTeam,
      commenceTime: game.commenceTime,
      gameDate: game.gameDate,
      weatherSnapshot: game.weatherSnapshot,
      oddsSnapshot: game.oddsSnapshot,
      rawEvent: game.rawEvent
    })}`
  ].join('\n');

  return { slateText, evidenceText };
}

function collectWorkflowToolEvidence(workflowResult: unknown): string[] {
  if (!workflowResult || typeof workflowResult !== 'object') return [];
  const wr = workflowResult as Record<string, any>;
  const parts: string[] = [];
  const pushText = (label: string, value: unknown): void => {
    if (value === null || value === undefined) return;
    const text = typeof value === 'string' ? value.trim() : safeJson(value);
    if (!text) return;
    parts.push(`[TOOL:${label}]\n${text.slice(0, 8000)}`);
  };

  const dossier = wr.curatedDossier;
  if (dossier && Array.isArray(dossier.sections)) {
    for (const section of dossier.sections) {
      if (!section || typeof section !== 'object') continue;
      const tool = String((section as any).tool || 'tool');
      const eventId = typeof (section as any).event_id === 'string'
        ? ` EVENT:${(section as any).event_id}`
        : '';
      const summary = (section as any).summary;
      if (typeof summary === 'string' && summary.trim()) {
        parts.push(`[TOOL:${tool}${eventId}]\n${summary.trim().slice(0, 8000)}`);
      } else if ((section as any).data !== undefined) {
        pushText(`${tool}${eventId}`, (section as any).data);
      }
    }
  }

  if (Array.isArray(wr.events)) {
    for (const ev of wr.events) {
      if (!ev || typeof ev !== 'object') continue;
      const action = String((ev as any).action || '');
      const tool = String((ev as any).tool || action.replace(/^Executed Tool:?\s*/i, ''));
      if (!/^Executed Tool/i.test(action) && !(ev as any).tool) continue;
      pushText(tool || 'tool', (ev as any).output);
    }
  }

  if (Array.isArray(wr.toolResults)) {
    for (const tr of wr.toolResults) {
      if (!tr || typeof tr !== 'object') continue;
      pushText(String((tr as any).tool || 'tool'), (tr as any).summary ?? (tr as any).output ?? tr);
    }
  }

  return parts;
}

function buildClaimContext(
  input: VerifyMorningJudgeOutputInput
): ClaimContext {
  const { game } = input;
  const { slateText, evidenceText: baseEvidence } = buildMorningJudgeContext(game);
  const toolEvidence = collectWorkflowToolEvidence(input.workflowResult).join('\n');
  const evidenceText = [
    baseEvidence,
    typeof input.pregameBlock === 'string' && input.pregameBlock.trim() ? input.pregameBlock.trim() : '',
    toolEvidence,
    typeof input.evidenceText === 'string' && input.evidenceText.trim() ? input.evidenceText.trim() : ''
  ]
    .filter(Boolean)
    .join('\n');

  const successfulEvidence = extractSuccessfulEvidenceText(evidenceText);
  const headers = parseGameHeaders(slateText);
  const ownDescriptors = buildTeamDescriptors(headers, [], true);
  const allTeamDescriptors = buildTeamDescriptors([], [], true);
  const injuries = extractAuthoritativeInjuries(successfulEvidence, slateText);

  return {
    eventId: game.eventId,
    slateText,
    evidenceText,
    successfulEvidence,
    headers,
    supportedTeamKeys: new Set(ownDescriptors.map(d => d.key)),
    allTeamDescriptors,
    injuries
  };
}

function findUncorroboratedNumericClaims(
  text: string,
  evidenceText: string
): { numbers: number[]; invalidRows: string[] } {
  const frame: UniversalDataFrame = {
    format: 'unstructured_text',
    isCompactSlate: false,
    rowCount: 1,
    columnCount: 0,
    columns: [],
    rows: [],
    factLedger: {
      rowIds: [],
      rowMap: {},
      corroboratedNumbers: [],
      factEntries: [],
      rollups: [],
      anomalyRowIds: []
    },
    warnings: []
  };
  const target: Record<string, any> = { summary: text };
  const audit = verifyUniversalFacts(target, {
    universalFrame: frame,
    toolOutputs: [evidenceText],
    applySanitization: false
  });
  return {
    numbers: audit.uncorroboratedNumericClaims,
    invalidRows: audit.invalidRowCitations
  };
}

function checkClaimText(text: string, ctx: ClaimContext): string[] {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  const violations: string[] = [];

  // 1. Team names must be the two teams in this game. Do not flag a shared city
  // alias (e.g. "Kansas City" for Chiefs and Royals) as an outsider team.
  const ownAliases = new Set(
    buildTeamDescriptors(ctx.headers, ctx.injuries, true).flatMap(d => [
      ...d.nameAliases,
      ...d.abbrAliases
    ].map(a => a.toLowerCase()))
  );
  const mentions = findTeamMentionsInText(raw, ctx.allTeamDescriptors);
  const outsiders = new Map<string, string>();
  for (const mention of mentions) {
    if (ctx.supportedTeamKeys.has(mention.team.key)) continue;
    const matchedText = raw.slice(mention.start, mention.end).trim().toLowerCase();
    if (ownAliases.has(matchedText)) continue;
    outsiders.set(mention.team.key, mention.team.label);
  }
  for (const label of outsiders.values()) {
    violations.push(`Unsupported team mentioned ("${label}") is not in this game.`);
  }

  // 2. Reuse the existing claim grounding audit for form/records/health claims.
  const grounding = auditClaimGrounding({ summary: raw }, ctx.evidenceText, ctx.slateText, {
    skipRowSideCheck: true
  });
  if (!grounding.pass) violations.push(...grounding.violations);

  // 3. Reuse the pull-before-pass audit for false missing-data claims.
  const missingData = auditPullBeforePass(raw, ctx.evidenceText, ctx.slateText, {
    headers: ctx.headers,
    activeEventIds: [ctx.eventId]
  });
  if (!missingData.pass) violations.push(...missingData.violations);

  // 4. Reuse the injury attribution audit for wrong-team injuries.
  const injuryAudit = auditInjuryAttribution(raw, ctx.evidenceText, ctx.slateText);
  if (!injuryAudit.pass) violations.push(...injuryAudit.violations);

  // 5. Players cited with an injury status must exist in successful evidence.
  const unconfirmedPlayers = findUnconfirmedCitedPlayersInClause(
    raw,
    ctx.headers,
    ctx.injuries,
    ctx.successfulEvidence
  );
  for (const player of unconfirmedPlayers) {
    violations.push(`Unsupported player mention ("${player}") is not present in the supplied evidence.`);
  }

  // 6. Numbers and row references must be in the supplied evidence.
  const numeric = findUncorroboratedNumericClaims(raw, ctx.successfulEvidence);
  if (numeric.numbers.length > 0) {
    violations.push(`Numeric claim(s) not found in supplied evidence: ${numeric.numbers.join(', ')}.`);
  }
  if (numeric.invalidRows.length > 0) {
    violations.push(`Unverified row reference(s): ${numeric.invalidRows.join(', ')}.`);
  }

  return Array.from(new Set(violations));
}

function validateV1Structure(j: Record<string, any>, game: SlateGame): string[] {
  const errors: string[] = [];
  if (typeof j.likelyWinner !== 'string' || !j.likelyWinner.trim()) {
    errors.push('missing likelyWinner');
  } else if (
    !areTeamsEqual(j.likelyWinner, game.homeTeam) &&
    !areTeamsEqual(j.likelyWinner, game.awayTeam)
  ) {
    errors.push(`likelyWinner "${j.likelyWinner}" does not match ${game.awayTeam} or ${game.homeTeam}`);
  }

  if (!isFiniteNumber(j.winProbHome) || j.winProbHome < 0.01 || j.winProbHome > 0.99) {
    errors.push('winProbHome must be a number from 0.01 to 0.99');
  }
  if (j.winProbAway !== undefined && j.winProbAway !== null) {
    if (!isFiniteNumber(j.winProbAway) || j.winProbAway < 0.01 || j.winProbAway > 0.99) {
      errors.push('winProbAway must be a number from 0.01 to 0.99');
    } else if (
      isFiniteNumber(j.winProbHome) &&
      Math.abs(j.winProbHome + j.winProbAway - 1) > 0.02
    ) {
      errors.push(`winProbHome ${j.winProbHome} + winProbAway ${j.winProbAway} must sum to 1`);
    }
  }

  if (!isFiniteNumber(j.fairSpread)) {
    errors.push('fairSpread must be a finite number');
  } else {
    const limit = getMarginLimit(game.sport);
    if (limit !== undefined && Math.abs(j.fairSpread) > limit) {
      errors.push(`fairSpread ${j.fairSpread} is outside the ${game.sport} bound ±${limit}`);
    }
    if (
      isFiniteNumber(j.winProbHome) &&
      ((j.winProbHome > 0.5 && j.fairSpread > 0) ||
        (j.winProbHome < 0.5 && j.fairSpread < 0))
    ) {
      errors.push(`fairSpread ${j.fairSpread} contradicts winProbHome ${j.winProbHome}`);
    }
  }

  if (!('fairTotal' in j)) {
    errors.push('missing fairTotal');
  } else if (j.fairTotal !== null) {
    if (!isFiniteNumber(j.fairTotal) || j.fairTotal <= 0) {
      errors.push('fairTotal must be a positive finite number or null');
    } else {
      const range = getTotalRange(game.sport);
      if (range && (j.fairTotal < range.min || j.fairTotal > range.max)) {
        errors.push(`fairTotal ${j.fairTotal} is outside the ${game.sport} range ${range.min}-${range.max}`);
      }
    }
  }

  if (!['over', 'under', 'none'].includes(j.totalLean)) {
    errors.push('totalLean must be over, under, or none');
  } else {
    const postedTotal = finiteOrNull(game.oddsSnapshot?.overUnder);
    if (isFiniteNumber(j.fairTotal) && postedTotal !== null) {
      const diff = j.fairTotal - postedTotal;
      const band = judgmentLeanBand(game.sport).total;
      const expected = Math.abs(diff) < band ? 'none' : diff > 0 ? 'over' : 'under';
      if (j.totalLean !== expected) {
        errors.push(
          `totalLean ${j.totalLean} does not match fairTotal ${j.fairTotal} vs posted total ${postedTotal} (expected ${expected})`
        );
      }
    } else if (j.fairTotal === null && j.totalLean !== 'none') {
      errors.push(`totalLean ${j.totalLean} has no fairTotal`);
    }
  }

  if (j.arguments !== undefined && !Array.isArray(j.arguments)) {
    errors.push('arguments must be an array');
  }
  if (j.invalidationConditions !== undefined && !Array.isArray(j.invalidationConditions)) {
    errors.push('invalidationConditions must be an array');
  }
  return errors;
}

function validateV2Structure(j: Record<string, any>, game: SlateGame): string[] {
  const errors: string[] = [];
  if (!['home', 'away', 'pass'].includes(j.side)) {
    errors.push('side must be home, away, or pass');
  }
  if (!isFiniteNumber(j.projMargin)) {
    errors.push('projMargin must be a finite number');
  } else {
    const limit = getMarginLimit(game.sport);
    if (limit !== undefined && Math.abs(j.projMargin) > limit) {
      errors.push(`projMargin ${j.projMargin} is outside the ${game.sport} bound ±${limit}`);
    }
  }
  if (!isFiniteNumber(j.projTotal) || j.projTotal <= 0) {
    errors.push('projTotal must be a positive finite number');
  } else {
    const range = getTotalRange(game.sport);
    if (range && (j.projTotal < range.min || j.projTotal > range.max)) {
      errors.push(`projTotal ${j.projTotal} is outside the ${game.sport} range ${range.min}-${range.max}`);
    }
  }
  if (!['over', 'under', 'pass'].includes(j.totalLean)) {
    errors.push('totalLean must be over, under, or pass');
  }
  if (!isFiniteNumber(j.confidence) || j.confidence < 0 || j.confidence > 1) {
    errors.push('confidence must be a number from 0 to 1');
  }
  if (!Array.isArray(j.reasons) || j.reasons.length < 1 || j.reasons.length > 3) {
    errors.push('reasons must contain 1 to 3 strings');
  } else {
    for (const reason of j.reasons) {
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 140) {
        errors.push('each reason must be a non-empty string of at most 140 characters');
        break;
      }
    }
  }
  if (j.factors !== undefined) {
    if (!Array.isArray(j.factors) || j.factors.length > FACTOR_MAX_PER_JUDGMENT) {
      errors.push(`factors must be an array of at most ${FACTOR_MAX_PER_JUDGMENT} items`);
    } else {
      for (const factor of j.factors) {
        const id = typeof factor?.id === 'string' ? factor.id : '';
        const kind = typeof factor?.evidence?.kind === 'string' ? factor.evidence.kind : '';
        const ref = typeof factor?.evidence?.ref === 'string' ? factor.evidence.ref.trim() : '';
        if (
          !(REGISTRY_IDS as readonly string[]).includes(id) ||
          !(FACTOR_EVIDENCE_KINDS as readonly string[]).includes(kind) ||
          !ref ||
          ref.length > 200
        ) {
          errors.push('factors contain an invalid id, evidence kind, or ref');
          break;
        }
      }
    }
  }

  const postedSpread = finiteOrNull(game.oddsSnapshot?.spread);
  const postedTotal = finiteOrNull(game.oddsSnapshot?.overUnder);

  if (['home', 'away', 'pass'].includes(j.side) && isFiniteNumber(j.projMargin)) {
    const candidate = {
      schemaVersion: 2,
      eventId: game.eventId,
      sport: game.sport,
      side: j.side,
      projMargin: j.projMargin,
      projTotal: isFiniteNumber(j.projTotal) ? j.projTotal : 1,
      totalLean: ['over', 'under', 'pass'].includes(j.totalLean) ? j.totalLean : 'pass',
      confidence: isFiniteNumber(j.confidence) ? j.confidence : 0,
      reasons: Array.isArray(j.reasons) ? j.reasons : []
    } as JudgmentV2;
    const derived = deriveJudgmentV2Picks(candidate, { spread: postedSpread, total: postedTotal });
    if (j.side !== derived.judgment.side) {
      const spreadNote = postedSpread !== null ? ` with posted spread ${postedSpread}` : '';
      errors.push(
        `side ${j.side} does not match projMargin ${j.projMargin}${spreadNote} (expected ${derived.judgment.side})`
      );
    }
  }

  if (
    ['over', 'under', 'pass'].includes(j.totalLean) &&
    isFiniteNumber(j.projTotal) &&
    postedTotal !== null
  ) {
    const diff = j.projTotal - postedTotal;
    const band = judgmentLeanBand(game.sport).total;
    const expected = Math.abs(diff) < band ? 'pass' : diff > 0 ? 'over' : 'under';
    if (j.totalLean !== expected) {
      errors.push(
        `totalLean ${j.totalLean} does not match projTotal ${j.projTotal} vs posted total ${postedTotal} (expected ${expected})`
      );
    }
  }
  return errors;
}

function collectMarketWarnings(
  j: Record<string, any>,
  game: SlateGame,
  v2: boolean
): string[] {
  const warnings: string[] = [];
  const postedSpread = finiteOrNull(game.oddsSnapshot?.spread);
  const postedTotal = finiteOrNull(game.oddsSnapshot?.overUnder);
  if (postedSpread !== null) {
    const projectedMargin = v2
      ? (isFiniteNumber(j.projMargin) ? j.projMargin : null)
      : (isFiniteNumber(j.fairSpread) ? -j.fairSpread : null);
    if (projectedMargin !== null) {
      const delta = Math.abs(projectedMargin - (-postedSpread));
      if (delta > MORNING_JUDGE_MARKET_WARN_SPREAD) {
        warnings.push(
          `projected home margin ${projectedMargin} vs posted spread ${postedSpread} (delta ${Number(delta.toFixed(2))})`
        );
      }
    }
  }
  if (postedTotal !== null) {
    const projectedTotal = v2
      ? (isFiniteNumber(j.projTotal) ? j.projTotal : null)
      : (isFiniteNumber(j.fairTotal) ? j.fairTotal : null);
    if (projectedTotal !== null) {
      const delta = Math.abs(projectedTotal - postedTotal);
      if (delta > MORNING_JUDGE_MARKET_WARN_TOTAL) {
        warnings.push(
          `projected total ${projectedTotal} vs posted total ${postedTotal} (delta ${Number(delta.toFixed(2))})`
        );
      }
    }
  }
  return warnings;
}

function rejectResult(
  game: SlateGame,
  error: string,
  verification: MorningJudgeVerificationSummary,
  warnings: string[]
): VerifyMorningJudgeOutputResult {
  const fullError = `morning_judge_verify: ${error}`;
  console.warn(`[MorningJudge] verification rejected event=${game.eventId}: ${fullError}`);
  return { ok: false, error: fullError, verification, warnings };
}

export function verifyMorningJudgeOutput(
  input: VerifyMorningJudgeOutputInput
): VerifyMorningJudgeOutputResult {
  const { game } = input;
  const only = input.judgment;
  if (!only || typeof only !== 'object' || Array.isArray(only)) {
    const verification: MorningJudgeVerificationSummary = {
      status: 'rejected',
      checked: 0,
      unsupported: 0,
      stripped: 0,
      structuralFailures: 1,
      marketWarnings: 0
    };
    return rejectResult(game, 'judge output is not an object', verification, []);
  }

  const v2 = input.v2 ?? (
    'projMargin' in only ||
    'projTotal' in only ||
    'schemaVersion' in only ||
    (!('winProbHome' in only) && 'side' in only)
  );
  const judgment: Record<string, any> = JSON.parse(JSON.stringify(only));
  const structuralErrors = v2
    ? validateV2Structure(judgment, game)
    : validateV1Structure(judgment, game);
  const marketWarnings = collectMarketWarnings(judgment, game, v2);

  for (const warning of marketWarnings) {
    console.warn(`[MorningJudge] verification market warning event=${game.eventId}: ${warning}`);
  }

  if (structuralErrors.length > 0) {
    const verification: MorningJudgeVerificationSummary = {
      status: 'rejected',
      checked: 0,
      unsupported: 0,
      stripped: 0,
      structuralFailures: structuralErrors.length,
      marketWarnings: marketWarnings.length
    };
    return rejectResult(game, structuralErrors.join('; '), verification, marketWarnings);
  }

  const ctx = buildClaimContext(input);
  let checked = 0;
  let unsupported = 0;
  let stripped = 0;

  if (v2) {
    const rawReasons: string[] = Array.isArray(judgment.reasons) ? judgment.reasons.map(String) : [];
    const keptReasons: string[] = [];
    const removed: Array<{ raw: string; violation: string }> = [];
    for (const raw of rawReasons) {
      checked++;
      const violations = checkClaimText(raw, ctx);
      if (violations.length === 0) {
        keptReasons.push(raw);
      } else {
        removed.push({ raw, violation: violations[0] || 'unsupported claim' });
      }
    }
    unsupported += removed.length;
    if (removed.length > 0) {
      if (keptReasons.length === 0) {
        const first = removed[0]!;
        const error = `unsupported reason (sole basis): ${first.violation}`;
        console.warn(
          `[MorningJudge] verification rejected claim event=${game.eventId} field=reasons ${JSON.stringify({
            raw: first.raw,
            cleaned: '',
            violation: first.violation
          })}`
        );
        const verification: MorningJudgeVerificationSummary = {
          status: 'rejected',
          checked,
          unsupported,
          stripped: 0,
          structuralFailures: 0,
          marketWarnings: marketWarnings.length
        };
        return rejectResult(game, error, verification, marketWarnings);
      }
      stripped += removed.length;
      const cleaned = keptReasons.join(' | ');
      for (const item of removed) {
        console.warn(
          `[MorningJudge] verification stripped reason event=${game.eventId} ${JSON.stringify({
            raw: item.raw,
            cleaned,
            violation: item.violation
          })}`
        );
      }
      judgment.reasons = keptReasons;
    }
  } else {
    const rawArguments: MorningArgument[] = Array.isArray(judgment.arguments)
      ? judgment.arguments
      : [];
    const keptArguments: MorningArgument[] = [];
    const removedArguments: Array<{ raw: string; violation: string }> = [];
    for (const arg of rawArguments) {
      const raw = [arg?.claim, arg?.supportingData].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).join(' — ');
      checked++;
      const violations = checkClaimText(raw, ctx);
      if (violations.length === 0) {
        keptArguments.push(arg);
      } else {
        removedArguments.push({ raw, violation: violations[0] || 'unsupported claim' });
      }
    }
    unsupported += removedArguments.length;
    if (removedArguments.length > 0) {
      if (keptArguments.length === 0) {
        const first = removedArguments[0]!;
        const error = `unsupported argument (sole basis): ${first.violation}`;
        console.warn(
          `[MorningJudge] verification rejected claim event=${game.eventId} field=arguments ${JSON.stringify({
            raw: first.raw,
            cleaned: '',
            violation: first.violation
          })}`
        );
        const verification: MorningJudgeVerificationSummary = {
          status: 'rejected',
          checked,
          unsupported,
          stripped: 0,
          structuralFailures: 0,
          marketWarnings: marketWarnings.length
        };
        return rejectResult(game, error, verification, marketWarnings);
      }
      stripped += removedArguments.length;
      const cleaned = keptArguments.map(a => a.claim).join(' | ');
      for (const item of removedArguments) {
        console.warn(
          `[MorningJudge] verification stripped argument event=${game.eventId} ${JSON.stringify({
            raw: item.raw,
            cleaned,
            violation: item.violation
          })}`
        );
      }
      judgment.arguments = keptArguments;
    }

    const rawInvalidations: string[] = Array.isArray(judgment.invalidationConditions)
      ? judgment.invalidationConditions.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const keptInvalidations: string[] = [];
    const removedInvalidations: Array<{ raw: string; violation: string }> = [];
    for (const raw of rawInvalidations) {
      checked++;
      const violations = checkClaimText(raw, ctx);
      if (violations.length === 0) {
        keptInvalidations.push(raw);
      } else {
        removedInvalidations.push({ raw, violation: violations[0] || 'unsupported claim' });
      }
    }
    unsupported += removedInvalidations.length;
    if (removedInvalidations.length > 0) {
      stripped += removedInvalidations.length;
      const cleaned = keptInvalidations.join(' | ');
      for (const item of removedInvalidations) {
        console.warn(
          `[MorningJudge] verification stripped invalidationCondition event=${game.eventId} ${JSON.stringify({
            raw: item.raw,
            cleaned,
            violation: item.violation
          })}`
        );
      }
      judgment.invalidationConditions = keptInvalidations;
    }
  }

  const verification: MorningJudgeVerificationSummary = {
    status: stripped > 0 ? 'repaired' : 'passed',
    checked,
    unsupported,
    stripped,
    structuralFailures: 0,
    marketWarnings: marketWarnings.length
  };
  return {
    ok: true,
    judgment: judgment as MorningJudgeOutput | JudgmentV2,
    verification,
    warnings: marketWarnings
  };
}
