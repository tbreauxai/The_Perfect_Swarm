import type { Agent } from "../agent.ts";
import type { SwarmContext } from "../context.ts";
import type { SwarmEngineSettings } from "../types.ts";
import type { AgentVariantConfig } from "../experiment.ts";
import type { SwarmStagePayload } from "./types.ts";
import {
  renderScorecardLines,
  renderCitedRows,
  type Blackboard,
} from "./blackboard.ts";
import {
  selectScorecardCritic,
  runScorecardCritic,
} from "./scorecardCritic.ts";
import {
  executeManagerSynthesis,
  type SynthesisPipelineResult,
} from "./synthesisPipeline.ts";
import { parseGameHeaders, filterPicksByCoverage } from "../context/gameHeaders.ts";
import { extractVetoedLegTargets, mergeVetoedLegTargets } from "../tools/claimGrounding.ts";
import { extractCriticScorecardApprovedRowIds, isBlanketCriticScorecard } from "../tools/criticAudit.ts";
import { filterCriticScorecardBySideSignals } from "../tools/claimGrounding/sideSignalGuard.ts";
import { extractRowOptions } from "../tools/marketRowBinding.ts";
import { partitionTaskAndContract, formatUserTaskSection } from "./analystExecution.ts";
import { renderPromptConsensusBlock } from "./consensusPipeline.ts";
import { MANAGER_SYSTEM_INSTRUCTION, NO_ROUNDED_PPG_RULE } from "./constants.ts";
import {
  planManagerFullBoardPages,
  pageBoardText,
  resolveManagerBoardLimits,
  buildFullBoardEntries,
  formatFullBoardCompactText,
  promptFitsBounds,
  type ManagerPageComposeInput
} from "../promptFitPolicy.ts";
import { buildCriticLegScope } from "./criticLegScope.ts";
import { MAX_SLATE_EVENTS } from "../contract/wireContract.ts";

function managerSystemForBudget(managerAgent: Agent, settings?: SwarmEngineSettings, activeVariant?: AgentVariantConfig): string {
  const base = (settings as any)?.managerInstruction
    || (settings as any)?.systemPrompts?.[(managerAgent as any).id || managerAgent.role]
    || (settings as any)?.systemPrompts?.[managerAgent.role]
    || (settings as any)?.systemPrompts?.['manager']
    || activeVariant?.systemPrompts?.[(managerAgent as any).id || managerAgent.role]
    || activeVariant?.systemPrompts?.[managerAgent.role]
    || activeVariant?.systemPrompts?.['manager']
    || MANAGER_SYSTEM_INSTRUCTION;
  return typeof base === 'string' && !base.includes('NEVER round or estimate PPG')
    ? `${base}\n\n${NO_ROUNDED_PPG_RULE}`
    : base || MANAGER_SYSTEM_INSTRUCTION;
}

/** Cap the consensus block so it cannot crowd out scorecards or the board in the manager prompt. */
export const SCORECARD_CONSENSUS_PROMPT_MAX_CHARS = 4000;

function capConsensusPromptBlock(block: string, maxChars: number): string {
  if (!block || block.length <= maxChars) return block;
  const marker = "\n  - ... consensus details trimmed for scorecard manager prompt budget";
  const lines = block.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const nextLen = used + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextLen + marker.length > maxChars) break;
    kept.push(line);
    used = nextLen;
  }
  if (kept.length === 0) {
    return `${block.slice(0, Math.max(0, maxChars - marker.length)).trimEnd()}${marker}`;
  }
  return `${kept.join("\n")}${marker}`;
}

export interface ScorecardManagerPromptOptions {
  /** Server-enumerated Critic-approved rows; when set, overrides blackboard re-derivation. */
  approvedRowIds?: string[];
  /** Mark the full board as context only; only the approved-row list is pickable. */
  boardContextOnly?: boolean;
}

function managerBoardHeading(options: ScorecardManagerPromptOptions): string {
  const heading = 'Board (cite these row ids, header first):';
  if (!options.boardContextOnly) return heading;
  return `${heading}\n[CONTEXT ONLY — NOT PICKABLE] The full board below is for context, not a pick list. Only Critic-approved rows listed above are pickable. Never cite a row id from this board unless it is in that list.`;
}

/**
 * The manager gets the brief, the scorecards, the cited rows, the consensus block when
 * available, and the board table. Cited rows are the analysts' shortlist. The board is
 * always there, capped, so a failed analyst seat cannot leave the manager with nothing to price.
 */
/** Fixed manager framing (brief, scorecards, shortlist, consensus) shared across board pages. */
export function renderScorecardManagerSharedFrame(
  bb: Blackboard,
  options: ScorecardManagerPromptOptions = {},
): string {
  const critic = !bb.critic
    ? "(no critic this run)"
    : (bb.critic as any).unstructured
      ? `critic (unstructured): ${(bb.critic as any).text}`
      : JSON.stringify(bb.critic);
  const coverageNote = bb.coveredEventIds && bb.coveredEventIds.length > 0
    ? `\nSpecialist Coverage: Analyst tools only covered event ID(s): ${bb.coveredEventIds.join(', ')}. Only recommend picks from covered games.\n`
    : '';
  const { userTask, contractBlock } = partitionTaskAndContract(bb.brief);
  const contractNote = contractBlock ? `\nOutput & Slate Contract:\n${contractBlock}\n` : '';
  const consensusBlock = bb.consensus
    ? capConsensusPromptBlock(
        renderPromptConsensusBlock(bb.consensus),
        SCORECARD_CONSENSUS_PROMPT_MAX_CHARS,
      )
    : '';
  const consensusSection = consensusBlock ? `\n\n${consensusBlock}` : '';
  const criticStructured = Boolean(bb.critic && !(bb.critic as any).unstructured);
  const criticBlanketVeto = Boolean(criticStructured && isBlanketCriticScorecard(bb.critic));
  const explicitApprovedRows = Array.isArray(options.approvedRowIds)
    ? Array.from(
        new Set(
          options.approvedRowIds
            .map((row) => String(row || '').trim().toUpperCase())
            .filter(Boolean),
        ),
      ).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    : null;
  const criticApprovedRows = explicitApprovedRows !== null
    ? explicitApprovedRows
    : (criticStructured && !criticBlanketVeto
        ? extractCriticScorecardApprovedRowIds(bb.critic).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
        : []);
  const approvedList = criticApprovedRows.join(', ') || 'none';
  const criticApprovedSection = !criticStructured && explicitApprovedRows === null
    ? ''
    : criticApprovedRows.length > 0
      ? `\n\nCritic-approved rows (Manager may cite ONLY these):\n${criticApprovedRows.join(', ')}\nPICKABLE rows (server-enumerated): ${approvedList}. Only these row ids are pickable; every other board row is CONTEXT ONLY and NOT PICKABLE.\nZero or low proposer overlap is not a reason to pass. The Manager may build picks from any Critic-approved row, even when every approved row comes from one proposer (a1 or a2). Do not invent rows and do not merge proposer claims into a consensus claim.`
      : `\n\nCritic-approved rows (Manager may cite ONLY these):\n(none - the Critic approved no rows; return picks: [] with wageringPass: true, pass: true, status: "no_play", and a clear reason)\nPICKABLE rows (server-enumerated): none. No row is pickable; do not pick any board row.`;
  const a1Set = new Set(bb.analystOverlap?.a1Rows || []);
  const a2Set = new Set(bb.analystOverlap?.a2Rows || []);
  const fullOverlap = Boolean(bb.analystOverlap && bb.analystOverlap.count > 0 &&
    a1Set.size === a2Set.size && Array.from(a1Set).every((row) => a2Set.has(row)));
  const overlapSection = bb.analystOverlap
    ? `\n\nAnalyst row overlap (a1 vs a2):\nOverlap: ${bb.analystOverlap.count} rows` +
      (bb.analystOverlap.count > 0 ? ` (${bb.analystOverlap.rows.join(', ')})` : '') +
      `\nRow sets: a1 [${bb.analystOverlap.a1Rows.join(', ') || 'none'}] | a2 [${bb.analystOverlap.a2Rows.join(', ') || 'none'}]` +
      (bb.analystOverlap.count === 0
        ? '\nWhen Overlap is 0 rows, do not claim analyst consensus or agreement.\nZero overlap is a normal outcome and is not an error or a reason to pass. Pick only Critic-approved rows; rows approved from a single proposer are valid.'
        : (fullOverlap
            ? ''
            : '\nLow or partial overlap is a normal outcome. Pick only Critic-approved rows and do not claim analyst agreement beyond the shared rows.'))
    : '';
  const controlPlaneBlock = String(bb.controlPlanePromptBlock || '').trim();
  const controlPlaneSection = controlPlaneBlock ? `\n\n${controlPlaneBlock}` : '';
  return `${formatUserTaskSection(userTask)}${contractNote}${coverageNote}${controlPlaneSection}
Analyst scorecards (one JSON per seat, rows are table row ids):
${renderScorecardLines(bb.scorecards)}

Critic scorecard:
${critic}${criticApprovedSection}

Analyst shortlist (rows an analyst cited):
${renderCitedRows(bb)}${overlapSection}${consensusSection}`;
}

/** Board-only paged manager prompt; the fixed frame travels once in the shared system block. */
export function renderScorecardManagerBoardPage(
  page: ManagerPageComposeInput,
  options: ScorecardManagerPromptOptions = {},
): string {
  const chunkLabel = page.chunkTotal && page.chunkTotal > 1
    ? ` (Chunk ${(page.chunkIndex ?? 0) + 1}/${page.chunkTotal})`
    : '';
  const frame = page.frameText ? `${page.frameText}\n\n` : '';
  return `${frame}Full Slate Part ${page.index + 1}/${page.total}${chunkLabel}

${managerBoardHeading(options)}
${pageBoardText(page.headersText, page.dossierText)}

Keep the existing output format. Give every leg as its row id (for example R12) from the board above. Never invent a row id. Return ONE final decision for the whole request (not one pick per page and not a candidate list): order the legs, return exactly the leg count the task asks for, and give row id, side, odds, and a reason for each leg. When the shared frame lists Critic-approved rows, cite only those rows${options.boardContextOnly ? '; rows outside that list are NOT PICKABLE' : ''}. Also include top-level winProbability (0 to 1): your honest estimate that the selected parlay wins; it is not confidence (null only when passing). A missing or out-of-range value blocks the lock (win_probability_missing / win_probability_out_of_range).`;
}

export function renderScorecardManagerPrompt(
  bb: Blackboard,
  options: ScorecardManagerPromptOptions = {},
): string {
  return `${renderScorecardManagerSharedFrame(bb, options)}

${managerBoardHeading(options)}
${bb.board || '(no board table in this request)'}

Keep the existing output format. Give every leg as its row id (for example R12) from the board above. Never invent a row id. Return ONE final decision for the whole request (not one pick per page and not a candidate list): order the legs, return exactly the leg count the task asks for, and give row id, side, odds, and a reason for each leg. When the shared frame lists Critic-approved rows, cite only those rows${options.boardContextOnly ? '; rows outside that list are NOT PICKABLE' : ''}. Also include top-level winProbability (0 to 1): your honest estimate that the selected parlay wins; it is not confidence (null only when passing). A missing or out-of-range value blocks the lock (win_probability_missing / win_probability_out_of_range).`;
}

/** In scorecard mode compileSynthesisPrompt is skipped (its prompt would be unused). */
export function emptySynthesisResult(): SynthesisPipelineResult {
  return {
    effectiveDynamicPrompt: "",
    effectiveCompiledReports: "",
    effectiveHistoricalContext: "",
    workflowOriginalPromptTokens: 0,
    workflowCompressedPromptTokens: 0,
    workflowPromptTokensSaved: 0,
    workflowDeduplicatedCount: 0,
  };
}

/**
 * Legs proposed by seats in scorecard mode. A seat can cite picks directly or put its
 * ticket rows in `parlay.rows`; both are proposals a veto may remove.
 */
export function collectScorecardProposedPicks(scorecards: any[], rowMap?: Map<string, any>): any[] {
  const out: any[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    const isObj = Boolean(raw) && typeof raw === 'object';
    const row = isObj ? (raw as any).row ?? (raw as any).rowId ?? (raw as any).id : raw;
    const id = typeof row === 'string' ? row.trim().toUpperCase() : '';
    if (/^R\d+$/.test(id)) {
      if (seen.has(id)) return;
      seen.add(id);
      const entry = rowMap?.get(id);
      const base: any = isObj ? { ...(raw as any), row: id } : { row: id };
      if (entry) {
        if (!base.side) base.side = entry.text;
        if (!base.eventId && entry.eventId) base.eventId = entry.eventId;
      }
      out.push(base);
      return;
    }
    if (isObj) out.push(raw);
  };
  for (const sc of Array.isArray(scorecards) ? scorecards : []) {
    if (!sc || typeof sc !== 'object' || sc.unstructured) continue;
    for (const pk of Array.isArray(sc.picks) ? sc.picks : []) push(pk);
    for (const row of Array.isArray(sc.parlay?.rows) ? sc.parlay.rows : []) push(row);
  }
  return out;
}

/**
 * Stage C leg scoping: restrict the Manager board, scorecards, critic card and cited rows
 * to games with a1/a2 proposed R# rows (top-4 pass-audit games on double no_play).
 */
export function scopeManagerBlackboardToProposedGames(blackboard: Blackboard): {
  blackboard: Blackboard;
  scoped: boolean;
  scopedGameCount: number;
  boardGameCount: number;
  scopedEventIds: string[];
  proposedRows: string[];
} {
  const allBoardHeaders = (blackboard.boardHeaders?.length
    ? blackboard.boardHeaders
    : parseGameHeaders(blackboard.board || blackboard.brief)
  ).slice(0, MAX_SLATE_EVENTS);
  const allBoardEntries = blackboard.boardEntries?.length
    ? blackboard.boardEntries
    : buildFullBoardEntries(allBoardHeaders, []);
  const managerLegScope = buildCriticLegScope(blackboard, allBoardHeaders, allBoardEntries, {
    useTopPassAuditFallback: true,
  });
  const scopedEventIds = new Set<string>();
  for (const leg of managerLegScope.legs) {
    if (leg.eventId) scopedEventIds.add(leg.eventId);
  }
  for (const row of managerLegScope.rowIds) {
    for (const header of allBoardHeaders) {
      if ((header.options || []).some((opt) => String(opt.id || '').toUpperCase() === row)) {
        scopedEventIds.add(header.eventId);
        break;
      }
    }
  }
  if (scopedEventIds.size === 0) {
    return {
      blackboard,
      scoped: false,
      scopedGameCount: allBoardHeaders.length,
      boardGameCount: allBoardHeaders.length,
      scopedEventIds: [],
      proposedRows: managerLegScope.rowIds,
    };
  }
  const scopedHeaders = allBoardHeaders.filter((header) => scopedEventIds.has(header.eventId));
  const scopedEntries = allBoardEntries.filter((entry) => scopedEventIds.has(entry.eventId));
  const allowedRows = new Set<string>();
  for (const header of scopedHeaders) {
    for (const opt of header.options || []) {
      const row = String(opt.id || '').toUpperCase();
      if (row) allowedRows.add(row);
    }
  }
  for (const entry of scopedEntries) {
    for (const match of String(entry.rows || '').matchAll(/\bR\d+\b/gi)) {
      allowedRows.add(match[0].toUpperCase());
    }
  }
  const scopedScorecards = blackboard.scorecards.map((sc) => {
    if ((sc as any).unstructured) return sc;
    const card = sc as any;
    const picks = (Array.isArray(card.picks) ? card.picks : []).filter((pick: any) =>
      allowedRows.has(String(pick?.row || pick?.rowId || pick?.id || pick || '').trim().toUpperCase())
    );
    const parlayRows = (Array.isArray(card.parlay?.rows) ? card.parlay.rows : [])
      .map((r: any) => String(typeof r === 'string' ? r : r?.row || r?.rowId || '').trim().toUpperCase())
      .filter((row: string) => allowedRows.has(row));
    if (picks.length === 0 && parlayRows.length === 0 && String(card.status || '').toLowerCase() !== 'no_play') {
      return null;
    }
    return {
      ...card,
      picks,
      ...(card.parlay && parlayRows.length > 0
        ? { parlay: { ...card.parlay, rows: parlayRows } }
        : { parlay: undefined }),
    };
  }).filter(Boolean) as Blackboard["scorecards"];
  const scopedCritic = blackboard.critic && !(blackboard.critic as any).unstructured
    ? {
        ...(blackboard.critic as any),
        picks: (Array.isArray((blackboard.critic as any).picks) ? (blackboard.critic as any).picks : [])
          .filter((pick: any) => allowedRows.has(String(pick?.row || pick?.rowId || pick?.id || pick || '').trim().toUpperCase())),
        row_risks: (Array.isArray((blackboard.critic as any).row_risks) ? (blackboard.critic as any).row_risks : [])
          .filter((risk: any) => allowedRows.has(String(risk?.row || '').trim().toUpperCase())),
      }
    : blackboard.critic;
  const scopedBlackboard: Blackboard = {
    ...blackboard,
    board: formatFullBoardCompactText(scopedHeaders, scopedEntries),
    boardHeaders: scopedHeaders,
    boardEntries: scopedEntries,
    scorecards: scopedScorecards,
    critic: scopedCritic,
    coveredEventIds: (blackboard.coveredEventIds || []).filter((id) => scopedEventIds.has(id)),
    citedRows: blackboard.citedRows.filter((row) =>
      allowedRows.has(String(row.row || '').trim().toUpperCase())
    ),
  };
  return {
    blackboard: scopedBlackboard,
    scoped: true,
    scopedGameCount: scopedHeaders.length,
    boardGameCount: allBoardHeaders.length,
    scopedEventIds: Array.from(scopedEventIds),
    proposedRows: managerLegScope.rowIds,
  };
}

/**
 * R2-S4 + R2-S5: optional critic scorecard, then the manager on the compact prompt.
 * Throws only when the whole manager chain fails, so the PS1 partial fallback in index.ts still applies.
 */
export async function executeScorecardSynthesis(p: {
  blackboard: Blackboard;
  managerAgent: Agent;
  analysts: Agent[];
  dedicatedCriticAgent: Agent | null;
  runCritic: boolean;
  context: SwarmContext;
  activeVariant?: AgentVariantConfig;
  bypassCache: boolean;
  settings?: SwarmEngineSettings;
  onStage?: (stagePayload: SwarmStagePayload) => void;
  /** AFTERNOON_CRITIC_LEG_SCOPE: send only proposed legs to the critic; manager still gets the full board. */
  criticPromptScope?: 'full_board' | 'proposed_legs';
}): Promise<any> {
  const { blackboard, managerAgent, context, bypassCache, settings, onStage } =
    p;
  if (p.runCritic) {
    const critic = selectScorecardCritic(
      managerAgent,
      p.analysts,
      p.dedicatedCriticAgent,
    );
    if (critic) {
      const entry = await runScorecardCritic({
        critic,
        blackboard,
        context,
        bypassCache,
        settings,
        onStage,
        analysts: p.analysts,
        ...(p.criticPromptScope ? { criticPromptScope: p.criticPromptScope } : {}),
      });
      if (entry) blackboard.critic = entry;
    }
  }
  const managerScope = scopeManagerBlackboardToProposedGames(blackboard);
  const managerBlackboard = managerScope.blackboard;
  if (managerScope.scoped) {
    context.addEvent({
      agentRole: "Scorecard Blackboard",
      action: "Manager Prompt Scoped to Proposed Games",
      modelName: "Local/Blackboard",
      prompt: `Manager scoped to ${managerScope.scopedGameCount} of ${managerScope.boardGameCount} game(s); rows: ${managerScope.proposedRows.join(', ') || 'top-4 pass-audit'}.`,
      output: {
        scopedGames: managerScope.scopedGameCount,
        boardGames: managerScope.boardGameCount,
        scopedEventIds: managerScope.scopedEventIds,
        proposedRows: managerScope.proposedRows,
      },
      durationMs: 0,
    });
  }
  const singleManagerPrompt = renderScorecardManagerPrompt(managerBlackboard);
  const managerLimits = resolveManagerBoardLimits(managerAgent);
  const managerSystemBudget = managerSystemForBudget(managerAgent, settings, p.activeVariant);
  const singleManagerFits = promptFitsBounds({
    systemInstruction: managerSystemBudget,
    prompt: singleManagerPrompt,
    bounds: {
      maxPromptChars: managerLimits.maxPromptChars,
      ...(managerLimits.maxInputTokens !== undefined ? { maxInputTokens: managerLimits.maxInputTokens } : {}),
    },
    reservedChars: 2,
  });
  const boardHeaders = managerBlackboard.boardHeaders || [];
  const boardEntries = managerBlackboard.boardEntries || [];
  let managerPromptPages: string[] | undefined;
  let managerPageSpecs: Array<{ index: number; total: number; eventIds: string[]; headersText: string; dossierText: string; frameText?: string }> | undefined;
  const managerSharedFrame = renderScorecardManagerSharedFrame(managerBlackboard);
  if (!singleManagerFits && boardHeaders.length > 0) {
    const planned = planManagerFullBoardPages({
      target: { provider: String(managerAgent.provider || ''), modelName: String(managerAgent.modelName || '') },
      headers: boardHeaders,
      entries: boardEntries,
      sharedFrame: managerSharedFrame,
      baseSystemInstruction: managerSystemBudget,
      maxPromptChars: managerLimits.maxPromptChars,
      ...(managerLimits.maxInputTokens !== undefined ? { maxInputTokens: managerLimits.maxInputTokens } : {}),
      maxPages: MAX_SLATE_EVENTS,
      maxGamesPerPage: 7,
      headerOptionsLimit: 0,
      toolSchemaChars: 2,
      // Reserve room for chunk labels and the manager seat feedback note appended before send.
      dossierCharReserve: 96,
      composePrompt: page => renderScorecardManagerBoardPage({
        headersText: page.headersText,
        dossierText: page.dossierText,
        eventIds: page.eventIds,
        index: page.index,
        total: page.total,
        ...(page.frameText !== undefined ? { frameText: page.frameText } : {}),
      }),
    });
    if (!planned || planned.plan.pages.length === 0) {
      throw new Error('Full-board manager paging required but no valid page plan fit provider budget; refusing truncated manager prompt.');
    }
    managerPromptPages = planned.plan.pages.map(page => page.prompt);
    managerPageSpecs = planned.plan.pages.map(page => ({
      index: page.index,
      total: page.total,
      eventIds: page.eventIds,
      headersText: page.headersText,
      dossierText: page.dossierText,
      ...(page.frameText !== undefined ? { frameText: page.frameText } : {}),
    }));
    context.addEvent({
      agentRole: "Scorecard Blackboard",
      action: "Manager Prompt Paged for Full Board",
      modelName: "Local/Blackboard",
      prompt: `Shared fixed frame (${managerSharedFrame.length} chars) built once; page prompts carry only page board data across ${managerPromptPages.length} page(s) and ${boardHeaders.length} game(s).`,
      output: {
        pages: managerPromptPages.length,
        games: boardHeaders.length,
        sharedFrameChars: managerSharedFrame.length,
        maxPagePromptChars: Math.max(...managerPromptPages.map(page => page.length)),
        ...(planned.framed ? { framePaged: true, systemChars: planned.system.length } : {}),
      },
      durationMs: 0,
    });
  }
  const managerPrompt = managerPromptPages?.[0] || singleManagerPrompt;
  try {
    onStage?.({
      stage: "manager_synthesis",
      task: blackboard.brief,
      scorecardMode: true,
      citedRows: blackboard.citedRows.length,
      ...(managerPromptPages ? { fullBoardParts: managerPromptPages.length, fullBoardGames: boardHeaders.length } : {}),
    });
  } catch {
    // a stream write error never fails the run
  }
  context.addEvent({
    agentRole: "Scorecard Blackboard",
    action: "Manager Prompt Compiled (scorecard mode)",
    modelName: "Local/Blackboard",
    prompt: `Manager prompt: ${managerPrompt.length} chars, ${managerBlackboard.scorecards.length} scorecard(s), ${managerBlackboard.citedRows.length} cited row(s), critic: ${managerBlackboard.critic ? "yes" : "no"}${managerPromptPages ? `, full-board parts: ${managerPromptPages.length}` : ""}`,
    durationMs: 0,
  });
  const criticHeaders = parseGameHeaders(blackboard.board || blackboard.brief);
  const criticRowMap = extractRowOptions([blackboard.board || blackboard.brief], criticHeaders);
  const specialistPicks = collectScorecardProposedPicks(blackboard.scorecards, criticRowMap);
  const rawCriticEntry: any = blackboard.critic;
  const criticSignalGuard =
    rawCriticEntry && !rawCriticEntry.unstructured && Array.isArray(rawCriticEntry.picks)
      ? filterCriticScorecardBySideSignals(rawCriticEntry, blackboard.board || blackboard.brief || "", {
          ...(blackboard.boardHeaders ? { headers: blackboard.boardHeaders } : {}),
        })
      : null;
  const criticEntry: any = criticSignalGuard?.applied ? criticSignalGuard.scorecard : rawCriticEntry;
  const criticStructured = Boolean(criticEntry && !criticEntry.unstructured);
  // `status: no_play` and `picks: []` are critic vetoes, never approval.
  const criticBlanketVeto = Boolean(criticStructured && isBlanketCriticScorecard(criticEntry));
  const criticApprovedRowIds = criticStructured && !criticBlanketVeto
    ? extractCriticScorecardApprovedRowIds(criticEntry)
    : [];
  const criticVerdictApproved = criticEntry
    ? (criticStructured
        ? !criticBlanketVeto &&
          criticEntry.approve_all !== false &&
          String(criticEntry.verdict || '').trim().toLowerCase() !== 'veto'
        : false)
    : undefined;
  // An unstructured critic veto must still name rows, so its targets can be matched
  // against the proposal. A blanket no_play/picks:[] veto gets a generic veto text with
  // no row ids so it cannot be rewritten into a single-wager survivor.
  const criticVetoTexts = (() => {
    const c: any = blackboard.critic;
    if (!c) return [] as string[];
    if (c.unstructured) return [String(c.text || '')].filter(Boolean);
    if (criticBlanketVeto) {
      const detail = String(c.key_risk || c.summary || c.verdict || '')
        .replace(/\bR\d+\b/gi, 'the cited row')
        .trim();
      return [
        `Risk Critic issued a blanket NO PLAY veto with no approved picks${detail ? `: ${detail}` : '.'}`
      ];
    }
    if (c.verdict === 'veto' || c.approve_all === false) {
      return [String(c.summary || c.verdict || c.notes || '')].filter(Boolean);
    }
    return [] as string[];
  })();
  const criticStructuredVetoedLegs = criticBlanketVeto
    ? []
    : (Array.isArray(criticEntry?.vetoedLegs) ? criticEntry.vetoedLegs : []);
  const criticVetoedLegs = criticBlanketVeto
    ? []
    : mergeVetoedLegTargets(
        criticStructuredVetoedLegs,
        criticVetoTexts.length > 0 ? extractVetoedLegTargets(criticVetoTexts, criticHeaders, criticRowMap) : []
      );
  const result = await executeManagerSynthesis(
    managerAgent,
    managerPrompt,
    context,
    p.activeVariant,
    bypassCache,
    settings,
    blackboard.coveredEventIds,
    {
      ...(managerBlackboard.board ? { rawBoard: managerBlackboard.board } : {}),
      ...(managerPromptPages && managerPromptPages.length > 1 ? { promptPages: managerPromptPages } : {}),
      ...(managerPageSpecs && managerPageSpecs.length > 1 ? {
        pageSpecs: managerPageSpecs,
        sharedFrame: managerSharedFrame,
        pageHeaders: boardHeaders,
        pageEntries: boardEntries,
        composePagePrompt: renderScorecardManagerBoardPage,
      } : {}),
      ...(specialistPicks.length > 0 ? { specialistPicks } : {}),
      ...(criticEntry ? { criticScorecard: criticEntry } : {}),
      ...(criticApprovedRowIds.length > 0 ? { approvedRowIds: criticApprovedRowIds } : {}),
      ...(typeof criticVerdictApproved === 'boolean' ? { criticVerdictApproved } : {}),
      ...(p.runCritic && (!criticEntry || criticEntry.unstructured) ? { criticAuditFailed: true } : {}),
      ...(criticBlanketVeto ? { criticBlanketVeto: true } : {}),
      ...(criticVetoTexts.length > 0 ? { criticVetoes: criticVetoTexts } : {}),
      ...(criticVetoedLegs.length > 0 ? { vetoedLegs: criticVetoedLegs } : {}),
    },
  );

  if (blackboard.coveredEventIds && blackboard.coveredEventIds.length > 0 && Array.isArray(result?.picks)) {
    const headers = parseGameHeaders(blackboard.board || blackboard.brief);
    const originalCount = result.picks.length;
    result.picks = filterPicksByCoverage(result.picks, blackboard.coveredEventIds, headers);
    if (result.picks.length === 0 && originalCount > 0) {
      result.ui_title = 'Insufficient data';
      result.status = 'no_play';
      result.reason = 'no picks with specialist coverage';
    }
  }

  return result;
}
