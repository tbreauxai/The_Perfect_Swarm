import { parseGameHeaders, renderHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { formatUserTaskSection, partitionTaskAndContract } from '../../src/swarm/engine/analystExecution.ts';
import {
  ANALYST_SYSTEM_INSTRUCTION,
  MANAGER_SYSTEM_INSTRUCTION,
  NO_ROUNDED_PPG_RULE,
  UNCERTAIN_QUESTIONABLE_RULE,
} from '../../src/swarm/engine/constants.ts';
import { renderScorecardInstruction, scorecardV2 } from '../../src/swarm/engine/scorecard.ts';
import { renderCriticPrompt } from '../../src/swarm/engine/scorecardCritic.ts';
import { renderScorecardManagerPrompt } from '../../src/swarm/engine/scorecardManager.ts';
import { isQuantSeatName } from '../../src/swarm/engine/seatToolLoop.ts';
import type { Blackboard } from '../../src/swarm/engine/blackboard.ts';
import type { ShadowSnapshot } from './adapter.ts';
import { validateShadowSnapshotContext } from './snapshotContext.ts';
import type {
  RowLineFreshness,
  RowLineMovement,
} from '../../src/swarm/tools/marketRowBinding.ts';
import type { ShadowCriticRowTaskEntry } from './types.ts';
import { formatMovementFields } from './lineMovement.ts';
import { buildEngineVetoRuleText } from './engineVeto.ts';
import {
  buildManagerTargetLegInstruction,
  MANAGER_WIN_PROBABILITY_INSTRUCTION,
  parseTargetLegCount,
} from './contracts.ts';
import {
  buildSnapshotBoardFreshness,
  formatBoardFreshnessPrompt,
  SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE,
  type ShadowBoardFreshness,
} from './lineFreshness.ts';
import { normalizeInjurySummary } from '../../src/swarm/injuryState.ts';
import {
  buildProposerShortlist,
  filterContextTextToShortlist,
  type ProposerShortlistResult,
} from './proposerShortlist.ts';

export const SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION =
  'You are the Swarm Scorecard Critic. You audit analyst scorecards against the full board and the exact cited row list. ' +
  'Do not choose picks or row ids. The server enumerates the cited rows; return exactly one verdict per enumerated row in the same order. ' +
  'Each verdict is "approve", "veto", or "risk", plus a short note; only "approve" lets the Manager use that row. ' +
  'Never invent rows or numbers. A veto or risk note MUST cite a specific defect in that row; general slate-level caution is not a defect in a row and must not veto each row. ' +
  'A generic label such as "heavy chalk risk" or "bare-exception risk" without the row-specific fact behind it is not a valid veto. ' +
  'Judge line movement ONLY between the row placed line (label) and the line check snapshot source; never use outside or live lines not in the prompt. ' +
  'If line check is matched with no movement against the pick, do not cite line movement against the pick. ' +
  'If line check is stale_line_date, stale_line_mismatch, stale_line_missing, or stale_line_age_unavailable, cite that named stale-line reason and never call it line movement; never approve a mismatch, missing source, or unavailable line age. ' +
  'Freshness, contra-steam, pFinal and edge-hurdle checks are precomputed per row by the shared engine veto module; read engineVeto on each row instead of restating thresholds. ' +
  'A row with an engineVeto rejection reason (for example stale_leg_line, contra_steam_leg, p_final_below_min, edge_below_min) MUST be vetoed with that named reason, never approved; a skipped check is named and does not fail a row on its own. ' +
  'A line check marked steam_against_leg is a fresh steam move against the cited side; veto it with that named reason. ' +
  'Compare each row with the same-game signal (fresh line-move side and healthier team); never approve a bare exception. ' +
  'Reply with ONE scorecard JSON object matching the CRITIC VERDICT OUTPUT FORMAT in the prompt. ' +
  'Do not emit picks or row_risks. Output strict JSON only.';

export interface PromptParts {
  systemInstruction: string;
  prompt: string;
}

function normalizeSnapshotInjuryContextLines(data: string): string[] {
  let section = '';
  return data.split(/\r?\n/).map((line) => {
    const header = line.trim().match(/^===\s*(.+?)\s*===$/);
    if (header) {
      section = header[1]!.trim().toUpperCase();
      return line;
    }
    const injuryField = line.match(/^(\s*Injuries\s*:\s*)(.*)$/i);
    if (injuryField) {
      const normalized = normalizeInjurySummary(
        injuryField[2],
        'missing_injury_data: snapshot has no injury read for this game',
      );
      if (normalized.state !== 'available') return `${injuryField[1]}${normalized.text}`;
      return line;
    }
    if (/^CRITICAL INJURIES & SCRATCHES$/i.test(section)) {
      const entry = line.match(/^(\s*\[[^\]]+\]\s*[^:]+:\s*)(.*)$/);
      if (entry) {
        const normalized = normalizeInjurySummary(
          entry[2],
          'missing_injury_data: snapshot has no injury read for this game',
        );
        if (normalized.state !== 'available') return `${entry[1]}${normalized.text}`;
      }
    }
    return line;
  });
}

function buildExtraSnapshotContext(data: string): string {
  return normalizeSnapshotInjuryContextLines(data)
    .filter((line) => !/^\s*event_id\s*=/.test(line) && !/^\s*===\s*COMPACT SLATE\s*===\s*$/i.test(line))
    .join('\n')
    .trim();
}

/**
 * Builds the slate block from snapshot data using the same compact-slate parser and
 * renderer the live analyst prompt uses. Extra context sections already present in
 * the snapshot data (intel, injuries, guardrails) are kept as Snapshot Context.
 */
export function buildSnapshotExtraContextParts(snapshot: ShadowSnapshot): {
  extra: string;
  gapLines: string[];
} {
  const extra = buildExtraSnapshotContext(snapshot.data);
  const snapshotCheck = validateShadowSnapshotContext(snapshot);
  const gapLines = snapshotCheck.dataGaps.flatMap((entry) =>
    entry.gaps.map((gap) => `[${entry.eventId}] ${gap}`),
  );
  return { extra, gapLines };
}

export interface PagedSnapshotContextMap {
  eventIds: string[];
  extraByEvent: Map<string, string[]>;
  gapsByEvent: Map<string, string[]>;
}

function escapeContextRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Maps snapshot extra context and gap lines to their event so a paged proposer
 * gets the same substantive context as the unpaged prompt on the page that
 * carries that event. Lines with no event id are spread round-robin over the
 * slate events, so every line reaches exactly one page and nothing is dropped.
 */
export function buildPagedSnapshotContextMap(
  snapshot: ShadowSnapshot,
  boardFreshness?: ShadowBoardFreshness,
): PagedSnapshotContextMap {
  const shortlist = snapshot.rowMath
    ? buildProposerShortlist({ snapshot, boardFreshness })
    : null;
  const shortlistActive = Boolean(shortlist && !shortlist.bypassed);
  const headers = shortlistActive ? shortlist!.headers : parseGameHeaders(snapshot.data, undefined);
  const eventIds = shortlistActive
    ? [...shortlist!.offeredEventIds]
    : Array.from(
        new Set(
          [...headers.map((header) => header.eventId), ...(snapshot.eventIds || [])]
            .map((id) => String(id || '').trim())
            .filter(Boolean),
        ),
      );
  const extraByEvent = new Map<string, string[]>();
  const gapsByEvent = new Map<string, string[]>();
  for (const id of eventIds) {
    extraByEvent.set(id.toLowerCase(), []);
    gapsByEvent.set(id.toLowerCase(), []);
  }
  if (eventIds.length === 0) return { eventIds, extraByEvent, gapsByEvent };
  const offeredEventSet = new Set(eventIds.map((id) => id.toLowerCase()));
  const patterns = eventIds
    .map((id) => ({
      id,
      rx: new RegExp(`(^|[^A-Za-z0-9_-])${escapeContextRegex(id)}(?=$|[^A-Za-z0-9_-])`, 'i'),
    }))
    .sort((a, b) => b.id.length - a.id.length);
  const findEventId = (text: string): string | null => {
    for (const { id, rx } of patterns) {
      if (rx.test(text)) return id;
    }
    return null;
  };
  const rawExtraContext = buildExtraSnapshotContext(snapshot.data);
  const extraContext = shortlistActive
    ? filterContextTextToShortlist(rawExtraContext, shortlist!.offeredEventIds, shortlist!.offeredRowIds)
    : rawExtraContext;
  const extraLines = extraContext.split(/\r?\n/);
  const units: Array<{ lines: string[] }> = [];
  let section = '';
  let pendingHeader: string | null = null;
  let buffer: string[] = [];
  let bufferHasEvent = false;
  const flush = () => {
    if (buffer.length > 0) {
      units.push({ lines: buffer });
      buffer = [];
      bufferHasEvent = false;
    }
  };
  for (const line of extraLines) {
    const trimmed = line.trim();
    const headerMatch = trimmed.match(/^===\s*(.+?)\s*===$/);
    if (headerMatch) {
      flush();
      section = headerMatch[1]!.trim();
      pendingHeader = trimmed;
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^GAME DOSSIER:/i.test(section)) continue;
    const lineEvent = findEventId(line);
    const isIntelSection = /^MATCHUP & ENVIRONMENTAL INTEL/i.test(section);
    if (!isIntelSection) {
      units.push({ lines: pendingHeader ? [pendingHeader, line] : [line] });
      pendingHeader = null;
      continue;
    }
    if (lineEvent && bufferHasEvent) flush();
    if (pendingHeader) {
      buffer.push(pendingHeader);
      pendingHeader = null;
    }
    if (lineEvent) bufferHasEvent = true;
    buffer.push(line);
  }
  flush();
  let globalCursor = 0;
  for (const unit of units) {
    const matched = findEventId(unit.lines.join('\n'));
    const target = matched || eventIds[globalCursor++ % eventIds.length]!;
    extraByEvent.get(target.toLowerCase())!.push(...unit.lines);
  }
  const snapshotCheck = validateShadowSnapshotContext(snapshot);
  for (const entry of snapshotCheck.dataGaps) {
    const key = String(entry.eventId || '').toLowerCase();
    if (shortlistActive && !offeredEventSet.has(key)) continue;
    const bucket = gapsByEvent.get(key);
    if (!bucket) continue;
    for (const gap of entry.gaps) bucket.push(`[${entry.eventId}] ${gap}`);
  }
  return { eventIds, extraByEvent, gapsByEvent };
}

export function pagedSnapshotContextForEvents(
  contextMap: PagedSnapshotContextMap,
  pageEventIds: string[],
): { extra: string; gapLines: string[] } {
  const extraLines: string[] = [];
  const gapLines: string[] = [];
  for (const raw of pageEventIds || []) {
    const key = String(raw || '').trim().toLowerCase();
    const extra = contextMap.extraByEvent.get(key);
    if (extra && extra.length > 0) extraLines.push(...extra);
    const gaps = contextMap.gapsByEvent.get(key);
    if (gaps && gaps.length > 0) gapLines.push(...gaps);
  }
  return { extra: extraLines.join('\n').trim(), gapLines };
}

export function buildSlateSection(
  snapshot: ShadowSnapshot,
  boardFreshness?: ShadowBoardFreshness,
): { text: string; gameCount: number; shortlist: ProposerShortlistResult } {
  const shortlist = buildProposerShortlist({ snapshot, boardFreshness });
  const headers = shortlist.headers;
  if (headers.length === 0) {
    if (shortlist.bypassed) {
      return { text: `\n\nGame Slate:\n${snapshot.data.trim()}`, gameCount: 0, shortlist };
    }
    return {
      text: `\n\nGame Slate:\n(no gate-eligible rows: ${shortlist.bypassReason || 'no_gate_eligible_rows'})`,
      gameCount: 0,
      shortlist,
    };
  }
  const maxOptions = Math.max(1, ...headers.map((header) => (header.options || []).length));
  const rendered = renderHeaders(headers, Number.MAX_SAFE_INTEGER, maxOptions);
  const { extra, gapLines } = buildSnapshotExtraContextParts(snapshot);
  const allGapLines = shortlist.bypassed ? gapLines : [] as string[];
  if (!shortlist.bypassed) {
    const gapParts: string[] = [];
    for (const line of gapLines) {
      const match = line.match(/^\[([^\]]+)\]/);
      if (!match) {
        gapParts.push(line);
        continue;
      }
      const eventId = match[1]!.trim().toLowerCase();
      if (shortlist.offeredEventIds.some((id) => id.toLowerCase() === eventId)) gapParts.push(line);
    }
    allGapLines.push(...gapParts);
  }
  const filteredExtra = shortlist.bypassed
    ? extra
    : filterContextTextToShortlist(extra, shortlist.offeredEventIds, shortlist.offeredRowIds);
  const gapBlock = allGapLines.length > 0 ? `Snapshot Data Gaps:\n${allGapLines.join('\n')}` : '';
  const contextParts = [filteredExtra, gapBlock].filter(Boolean);
  const contextBlock = contextParts.length > 0
    ? `\n\nSnapshot Context:\n${contextParts.join('\n\n')}`
    : '';
  return { text: `\n\nGame Slate:\n${rendered}${contextBlock}`, gameCount: headers.length, shortlist };
}

/**
 * Analyst proposer prompt in scorecard mode, built with the live engine's task/contract,
 * role-emphasis, compact-slate, and scorecard-output helpers.
 */
export function buildProposerSeatPrompt(
  snapshot: ShadowSnapshot,
  seat: 'a1' | 'a2',
  role: string,
  provider?: string,
  lessonsBlock?: string,
  boardFreshness?: ShadowBoardFreshness
): PromptParts {
  const systemPrompts = snapshot.settings.systemPrompts || {};
  const custom = systemPrompts[seat] || systemPrompts[role];
  let systemInstruction =
    typeof custom === 'string' && custom.trim() ? custom : ANALYST_SYSTEM_INSTRUCTION;
  if (!/uncertain_questionable/i.test(systemInstruction)) {
    systemInstruction = `${systemInstruction}\n\n${UNCERTAIN_QUESTIONABLE_RULE}`;
  }

  const { userTask, contractBlock } = partitionTaskAndContract(snapshot.task, snapshot.userPrompt);
  const contractPrompt = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : '';
  const freshness = boardFreshness || buildSnapshotBoardFreshness(snapshot);
  const { text: slateSection, gameCount, shortlist } = buildSlateSection(snapshot, freshness);
  const distinctGameHardRule =
    ` Hard distinct-game rule: NEVER select two legs from the same event_id (or opposing sides of the same matchup).` +
    (gameCount > 0
      ? ` Cap parlay legs at ${gameCount} distinct game(s).`
      : ' Cap parlay legs at the number of distinct games.');
  const isQuant = isQuantSeatName(seat) || /\bquant\b/i.test(role);
  const roleEmphasis =
    `\n\nRole Emphasis (${isQuant ? 'Quant Proposer' : 'Market Proposer'}): ` +
    (isQuant
      ? 'Lead with season/L5 form, splits, net margin, and asymmetric roster health; confirm with market steam.'
      : 'Lead with directional steam and line movement value; confirm with form and roster health.') +
    distinctGameHardRule;
  const freshnessSection = shortlist.bypassed
    ? formatBoardFreshnessPrompt(freshness)
    : formatBoardFreshnessPrompt(freshness, { rowIds: shortlist.offeredRowIds });
  const lessonsSection = lessonsBlock?.trim() ? `\n\n${lessonsBlock.trim()}` : '';
  const prompt =
    `${formatUserTaskSection(userTask || snapshot.task)}${contractPrompt}${roleEmphasis}${lessonsSection}${slateSection}${freshnessSection}` +
    renderScorecardInstruction(seat, scorecardV2());

  return { systemInstruction, prompt };
}

/**
 * Stage-2 Risk Critic prompt. The server enumerates the exact cited rows so the model
 * never chooses row ids: one ordered verdict entry per cited row.
 */
export function buildCriticSeatPrompt(
  blackboard: Blackboard,
  taskEntries: ShadowCriticRowTaskEntry[],
  freshnessByRow?: Map<string, RowLineFreshness>,
  movementsByRow?: Map<string, RowLineMovement>
): PromptParts {
  const basePrompt = renderCriticPrompt(blackboard, scorecardV2());
  const legacyAuditMarker = "\n\nAudit the analysts' picks against these rows";
  const markerIndex = basePrompt.indexOf(legacyAuditMarker);
  const contextPrompt = markerIndex >= 0 ? basePrompt.slice(0, markerIndex) : basePrompt;
  const rowIds = taskEntries.map((entry) => entry.row);
  const taskLines = taskEntries.map((entry, index) => {
    const lineCheck = entry.lineCheck
      ? ` | line check: ${entry.lineCheck.status} (${entry.lineCheck.reason})${entry.lineCheck.sourceLine ? ` | source line: ${entry.lineCheck.sourceLine}` : ''}`
      : '';
    const freshness = freshnessByRow?.get(String(entry.row || '').toUpperCase());
    const freshnessRejection =
      freshness?.ageStatus === 'age_unavailable' ? ` ${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}` : '';
    const freshnessText = freshness
      ? ` | freshness: ${freshness.ageStatus} ageMinutes=${freshness.ageMinutes !== null ? freshness.ageMinutes : 'age_unavailable'} asOf=${freshness.asOf || 'unavailable'} sourceDate=${freshness.sourceDate || 'unavailable'}${freshnessRejection}${freshness.stale ? ' STALE' : ''}`
      : '';
    const movement = movementsByRow?.get(String(entry.row || '').toUpperCase());
    const movementText = movement ? ` | movement: ${formatMovementFields(movement)}` : '';
    const engineVetoText = entry.engineVeto?.failure
      ? ` | engineVeto: ${entry.engineVeto.failure}`
      : '';
    return (
      `${index + 1}. row: ${entry.row} | market: ${entry.market} | side: ${entry.side} | label: ${entry.label} | analyst reason: ${entry.analystReason}${lineCheck}${freshnessText}${movementText}${engineVetoText}`
    );
  });
  const taskBlock = taskLines.length > 0 ? taskLines.join('\n') : '(no cited rows)';
  const exampleEntries = taskEntries
    .map((entry) => `{"row":"${entry.row}","verdict":"approve","note":"max 120 chars"}`)
    .join(',');
  const prompt = `${contextPrompt}

Critic task — exact cited rows (enumerated by the server; return one verdict per row in this exact order):
${taskBlock}

Audit each enumerated row against the full board and the analyst reasons above. For each row choose one verdict: "approve" (the Manager may use that row), "veto" (reject the row), or "risk" (flag a risk; not approved). Give one short note (1-120 chars) per row with the biggest risk or support. Each veto/risk note must cite a specific defect in that row; general slate-level caution is not a row defect and cannot veto rows individually. A generic label such as "heavy chalk risk" or "bare-exception risk" without the row-specific fact behind it is not a valid veto; real defects (stale line, fresh movement against pick, injury edge, unsupported claim) stay strict.
Line movement rubric: judge movement ONLY between the row placed line (label) and the line check snapshot source. When line check is matched with movement none or for, the line matches the row source; do not veto or flag it for line movement against the pick. When line check is stale_line_date, stale_line_mismatch, stale_line_missing, or stale_line_age_unavailable, cite that named stale-line reason; never approve a mismatch, missing source, or unavailable line age, and never turn a stale/foreign line into a line-movement veto on every row. Do not compare to current live or outside lines not in this prompt.
Engine veto gate: each row carries engineVeto computed by the shared engine rule module (freshness stale line, contra-steam against the picked side, pFinal floor on moneyline, and the dynamic edge hurdle). ${buildEngineVetoRuleText()} When engineVeto is not pass, veto with that named reason and never approve a rejected row. When engineVeto lists skippedChecks, that skipped check does not reject the row; the skipped checks are recorded on the leg under skippedChecks.
Line movement: each row carries opening line, current line, each with its own asOf and source, plus delta, direction, current line age, and steam flag. When line check is stale_line_date, stale_line_mismatch, stale_line_missing, or stale_line_age_unavailable, veto with that named stale-line reason. When line check is steam_against_leg or engineVeto reports contra_steam_leg, veto with that named reason, never approve silently. If opening=opening_missing, name the opening line missing; never treat it as zero or the current line.
Compare every row with the same-game signal: the side the fresh line moved toward and the healthier team; never approve a bare exception. Keep vetoes strict for real cited defects.

CRITIC VERDICT OUTPUT FORMAT (this overrides any other output format):
Reply with ONE JSON object and nothing else:
{"seat":"critic","verdicts":[${exampleEntries}]}
Rules:
- verdicts MUST contain exactly ${taskEntries.length} entries: the rows ${rowIds.join(', ') || 'none'}, in the exact same order.
- Do NOT add rows, omit rows, duplicate rows, or reorder rows.
- verdict is one of "approve", "veto", "risk"; only "approve" rows are allowed for the Manager.
- note is a short string (max 120 chars) for each row.
- Do not emit "picks", "row_risks", or other fields.
JSON only.`;
  return {
    systemInstruction: SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
    prompt,
  };
}

/** Manager prompt in scorecard mode (scorecards + critic scorecard + cited rows + capped board). */
export function buildManagerSeatPrompt(
  snapshot: ShadowSnapshot,
  blackboard: Blackboard,
  manager: { id?: string; role: string },
  lessonsBlock?: string,
  targetLegs?: number,
  approvedRowIds?: string[]
): PromptParts {
  const settings = snapshot.settings;
  const systemPrompts = settings.systemPrompts || {};
  const base =
    settings.managerInstruction ||
    systemPrompts[manager.id || manager.role] ||
    systemPrompts[manager.role] ||
    systemPrompts.manager ||
    MANAGER_SYSTEM_INSTRUCTION;
  const systemInstruction =
    typeof base === 'string' && !base.includes('NEVER round or estimate PPG')
      ? `${base}\n\n${NO_ROUNDED_PPG_RULE}`
      : base;
  const managerPrompt = renderScorecardManagerPrompt(blackboard, {
    ...(approvedRowIds ? { approvedRowIds } : {}),
    boardContextOnly: true,
  });
  const lessonsSection = lessonsBlock?.trim() ? `${lessonsBlock.trim()}\n\n` : '';
  const resolvedTargetLegs = targetLegs ?? parseTargetLegCount(snapshot.task, snapshot.userPrompt) ?? undefined;
  const targetLegSection = resolvedTargetLegs
    ? `\n\n${buildManagerTargetLegInstruction(resolvedTargetLegs)}`
    : `\n\n${MANAGER_WIN_PROBABILITY_INSTRUCTION}`;
  return {
    systemInstruction,
    prompt: `${lessonsSection}${managerPrompt}${targetLegSection}`,
  };
}
