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
import { extractRowOptions } from "../tools/marketRowBinding.ts";
import { partitionTaskAndContract, formatUserTaskSection } from "./analystExecution.ts";
import { renderPromptConsensusBlock } from "./consensusPipeline.ts";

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

/**
 * The manager gets the brief, the scorecards, the cited rows, the consensus block when
 * available, and the board table. Cited rows are the analysts' shortlist. The board is
 * always there, capped, so a failed analyst seat cannot leave the manager with nothing to price.
 */
export function renderScorecardManagerPrompt(bb: Blackboard): string {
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
  const controlPlaneBlock = String(bb.controlPlanePromptBlock || '').trim();
  const controlPlaneSection = controlPlaneBlock ? `\n\n${controlPlaneBlock}` : '';
  return `${formatUserTaskSection(userTask)}${contractNote}${coverageNote}${controlPlaneSection}
Analyst scorecards (one JSON per seat, rows are table row ids):
${renderScorecardLines(bb.scorecards)}

Critic scorecard:
${critic}

Analyst shortlist (rows an analyst cited):
${renderCitedRows(bb)}${consensusSection}

Board (cite these row ids, header first):
${bb.board || '(no board table in this request)'}

Keep the existing output format. Give every leg as its row id (for example R12) from the board above. Never invent a row id.`;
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
      });
      if (entry) blackboard.critic = entry;
    }
  }
  const managerPrompt = renderScorecardManagerPrompt(blackboard);
  try {
    onStage?.({
      stage: "manager_synthesis",
      task: blackboard.brief,
      scorecardMode: true,
      citedRows: blackboard.citedRows.length,
    });
  } catch {
    // a stream write error never fails the run
  }
  context.addEvent({
    agentRole: "Scorecard Blackboard",
    action: "Manager Prompt Compiled (scorecard mode)",
    modelName: "Local/Blackboard",
    prompt: `Manager prompt: ${managerPrompt.length} chars, ${blackboard.scorecards.length} scorecard(s), ${blackboard.citedRows.length} cited row(s), critic: ${blackboard.critic ? "yes" : "no"}`,
    durationMs: 0,
  });
  const criticHeaders = parseGameHeaders(blackboard.board || blackboard.brief);
  const criticRowMap = extractRowOptions([blackboard.board || blackboard.brief], criticHeaders);
  const specialistPicks = collectScorecardProposedPicks(blackboard.scorecards, criticRowMap);
  const criticEntry: any = blackboard.critic;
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
      ...(blackboard.board ? { rawBoard: blackboard.board } : {}),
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
