import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { MAX_SLATE_EVENTS } from '../../src/swarm/contract/wireContract.ts';
import {
  formatUserTaskSection,
  partitionTaskAndContract,
} from '../../src/swarm/engine/analystExecution.ts';
import type { Blackboard } from '../../src/swarm/engine/blackboard.ts';
import {
  COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION,
  COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION,
} from '../../src/swarm/engine/constants.ts';
import { buildFullBoardEntries, buildManagerSystemForTarget, fitCriticPromptToProvider } from '../../src/swarm/promptFitPolicy.ts';
import {
  renderCompactScorecardInstruction,
  scorecardV2,
} from '../../src/swarm/engine/scorecard.ts';
import {
  renderScorecardManagerBoardPage,
  renderScorecardManagerSharedFrame,
} from '../../src/swarm/engine/scorecardManager.ts';
import { isQuantSeatName } from '../../src/swarm/engine/seatToolLoop.ts';
import {
  fitSeatContent,
  getSeatFitBounds,
  seatContentFits,
  type FitSeatContentResult,
  type SeatFitPagingExtras,
  type SeatTrimStep,
} from '../../src/swarm/promptFitPolicy.ts';
import type { ShadowSnapshot } from './adapter.ts';
import {
  buildPagedSnapshotContextMap,
  pagedSnapshotContextForEvents,
  type PromptParts,
} from './prompts.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import { buildManagerTargetLegInstruction, MANAGER_WIN_PROBABILITY_INSTRUCTION } from './contracts.ts';
import {
  buildSnapshotBoardFreshness,
  formatBoardFreshnessPrompt,
  type ShadowBoardFreshness,
} from './lineFreshness.ts';
import { splitLessonsPromptBlock } from './lessons.ts';

/** Compact system instructions for lesson-only pages (no slate/board context). */
export const LESSON_ONLY_SCORECARD_SYSTEM_INSTRUCTION = 'Return JSON only for a lesson-only scorecard page.';
export const LESSON_ONLY_MANAGER_SYSTEM_INSTRUCTION = 'Return JSON only for a lesson-only manager page.';

/** 380 chars reserved on every paged proposer call for a one-shot repair note. */
export const PROPOSER_REPAIR_RESERVE_CHARS = 380;
export const PROPOSER_REPAIR_RESERVE_TEXT = (() => {
  const sample =
    ' [SYSTEM: Your previous reply was not a valid scorecard. Validation error: missing required field parlay.rows.targetFit. Reply again with one corrected JSON object only; keep the same row ids and output format.]';
  return sample.repeat(Math.ceil(PROPOSER_REPAIR_RESERVE_CHARS / sample.length)).slice(0, PROPOSER_REPAIR_RESERVE_CHARS);
})();

/** Fits a repair prompt inside the model bounds, shrinking the error text first. */
export function fitRepairPromptForSeat(params: {
  provider: string;
  model?: string;
  seatKind: 'analyst' | 'critic' | 'manager';
  systemInstruction: string;
  basePrompt: string;
  error?: string;
  buildRepairPrompt: (basePrompt: string, error?: string) => string;
  maxExtraChars?: number;
}): string {
  const bounds = getSeatFitBounds(params.provider, params.model, params.seatKind);
  const base = params.basePrompt;
  const fits = (candidate: string) => seatContentFits(params.systemInstruction, candidate, bounds);
  const builder = params.buildRepairPrompt;
  const maxExtra = params.maxExtraChars;
  const errorText = String(params.error || 'invalid output');
  const candidates: string[] = [];
  const first = builder(base, errorText.slice(0, 240));
  candidates.push(first);
  for (const cap of [160, 120, 80, 40]) {
    candidates.push(builder(base, errorText.slice(0, cap)));
  }
  candidates.push(builder(base, undefined));
  candidates.push(`${base}\n\nReturn the corrected JSON only.`);
  for (const candidate of candidates) {
    if (maxExtra !== undefined && candidate.length > base.length + maxExtra) continue;
    if (fits(candidate)) return candidate;
  }
  // Last resort: keep the base prompt unchanged (it already fits).
  return base;
}

export function fitProposerSeatContent(params: {
  snapshot: ShadowSnapshot;
  seat: 'a1' | 'a2';
  role: string;
  lessonsBlock?: string;
  provider: string;
  model?: string;
  /** Full provider chain this proposer may try; pages fit its smallest limit. */
  providers?: Array<{ provider: string; model?: string; modelName?: string }>;
  raw: PromptParts;
  boardFreshness?: ShadowBoardFreshness;
}): FitSeatContentResult {
  const { snapshot, seat, role, lessonsBlock, provider, model, raw } = params;
  const headers = parseGameHeaders(snapshot.data, undefined).slice(0, MAX_SLATE_EVENTS);
  const entries = parseSnapshotUnifiedDossier(snapshot.data);
  const { userTask, contractBlock } = partitionTaskAndContract(snapshot.task, snapshot.userPrompt);
  const contractPrompt = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : '';
  const isQuant = isQuantSeatName(seat) || /\bquant\b/i.test(role);
  const boardFreshness = params.boardFreshness || buildSnapshotBoardFreshness(snapshot);
  const roleLine =
    `\n\nRole Emphasis (${isQuant ? 'Quant Proposer' : 'Market Proposer'}): ` +
    (isQuant
      ? 'Lead with season/L5 form, splits, net margin, and asymmetric roster health; confirm with market steam.'
      : 'Lead with directional steam and line movement value; confirm with form and roster health.') +
    ` Hard distinct-game rule: NEVER select two legs from the same event_id; cap parlay legs at ${headers.length}.`;
  const rawLessons = String(lessonsBlock || '').trim();
  const pagedContextMap = buildPagedSnapshotContextMap(snapshot);
  const composePrompt = (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }, extras?: SeatFitPagingExtras) => {
    const pageLessons = extras?.requiredBlockText !== undefined ? extras.requiredBlockText : rawLessons;
    if (extras?.blockOnly) {
      const blankCard = JSON.stringify({
        seat,
        picks: [],
        edge: 0,
        key_risk: 'lessons page only',
        confidence: 0,
        status: 'no_play',
      });
      return (
        `${pageLessons}\n\nLessons delivery page ${page.index + 1}/${page.total} (lesson guidance only; no slate context).` +
        `\n\nReturn ONLY this valid scorecard JSON with no game picks: ${blankCard}`
      );
    }
    const lessonsSection = pageLessons ? `\n\n${pageLessons}` : '';
    const base = `${formatUserTaskSection(userTask || snapshot.task)}${contractPrompt}${roleLine}${lessonsSection}`;
    const pageEventIds = new Set((page.eventIds || []).map((id) => String(id).toLowerCase()));
    const pageRowIds = boardFreshness.rowIds.filter((rowId) =>
      pageEventIds.has((boardFreshness.eventIdByRow.get(rowId) || '').toLowerCase())
    );
    const freshnessSection = formatBoardFreshnessPrompt(boardFreshness, { rowIds: pageRowIds });
    const pageContext = pagedSnapshotContextForEvents(pagedContextMap, page.eventIds);
    const contextParts = [
      pageContext.extra,
      pageContext.gapLines.length > 0
        ? `Snapshot Data Gaps:\n${pageContext.gapLines.join('\n')}`
        : '',
    ].filter(Boolean);
    const snapshotContextSection = contextParts.length > 0
      ? `\n\nSnapshot Context:\n${contextParts.join('\n\n')}`
      : '';
    return (
      `${base}\n\nFull Slate Part ${page.index + 1}/${page.total}\n\nGame Slate:\n${page.headersText}` +
      `${page.dossierText ? `\n\nUnified Matchup Dossier:\n${page.dossierText}` : ''}` +
      snapshotContextSection +
      freshnessSection
    );
  };

  const chainProviders = params.providers && params.providers.length > 0
    ? params.providers
    : [{ provider, model }];
  return fitSeatContent({
    provider,
    model,
    kind: 'analyst',
    providers: chainProviders,
    systemInstruction: raw.systemInstruction,
    prompt: raw.prompt,
    paging: {
      headers,
      entries,
      pagedSystemInstruction: COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION,
      blockOnlySystemInstruction: LESSON_ONLY_SCORECARD_SYSTEM_INSTRUCTION,
      blockOnlySuffix: '',
      suffix: renderCompactScorecardInstruction(seat, scorecardV2()),
      repairReserveText: PROPOSER_REPAIR_RESERVE_TEXT,
      maxPages: MAX_SLATE_EVENTS,
      maxGamesPerPage: MAX_SLATE_EVENTS,
      headerOptionsLimit: 0,
      toolSchemaChars: 2,
      dossierCharReserve: 35,
      ...(rawLessons
        ? {
            requiredBlock: {
              name: 'lessons',
              text: rawLessons,
              split: splitLessonsPromptBlock,
            },
          }
        : {}),
      composePrompt,
    },
  });
}

export function fitCriticSeatContent(params: {
  provider: string;
  model?: string;
  raw: PromptParts;
}): FitSeatContentResult {
  const { provider, model, raw } = params;
  const trimSteps: SeatTrimStep[] = [
    {
      name: 'critic_prompt_compaction',
      apply: (prompt) => fitCriticPromptToProvider(provider, prompt, raw.systemInstruction, model).prompt,
    },
  ];
  return fitSeatContent({
    provider,
    model,
    kind: 'critic',
    systemInstruction: raw.systemInstruction,
    prompt: raw.prompt,
    trimSteps,
  });
}

export function fitManagerSeatContent(params: {
  snapshot: ShadowSnapshot;
  blackboard: Blackboard;
  provider: string;
  model?: string;
  lessonsBlock?: string;
  targetLegs?: number;
  approvedRowIds?: string[];
  raw: PromptParts;
}): FitSeatContentResult {
  const { snapshot, blackboard, provider, model, lessonsBlock, targetLegs, approvedRowIds, raw } = params;
  const headers = (blackboard.boardHeaders?.length
    ? blackboard.boardHeaders
    : parseGameHeaders(blackboard.board || snapshot.data, undefined)
  ).slice(0, MAX_SLATE_EVENTS);
  const rawEntries = blackboard.boardEntries?.length
    ? blackboard.boardEntries
    : parseSnapshotUnifiedDossier(snapshot.data);
  const entries = buildFullBoardEntries(headers, rawEntries);
  const lessons = String(lessonsBlock || '').trim();
  const sharedFrameBase = renderScorecardManagerSharedFrame(blackboard, {
    ...(approvedRowIds ? { approvedRowIds } : {}),
    boardContextOnly: true,
  });
  const targetLegSection = targetLegs
    ? `\n\n${buildManagerTargetLegInstruction(targetLegs)}`
    : `\n\n${MANAGER_WIN_PROBABILITY_INSTRUCTION}`;
  const sharedFrame = `${sharedFrameBase}${targetLegSection}`;
  const built = buildManagerSystemForTarget(
    { provider, modelName: model || '' },
    sharedFrame,
    raw.systemInstruction,
  );
  const pagedSystem =
    built?.system ||
    [COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION, sharedFrame].filter(Boolean).join('\n\n');
  const composePrompt = (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }, extras?: SeatFitPagingExtras) => {
    const pageLessons = extras?.requiredBlockText !== undefined ? extras.requiredBlockText : lessons;
    if (!pageLessons) {
      return renderScorecardManagerBoardPage(
        {
          headersText: page.headersText,
          dossierText: page.dossierText,
          eventIds: page.eventIds,
          index: page.index,
          total: page.total,
        },
        { boardContextOnly: true },
      );
    }
    if (extras?.blockOnly) {
      return (
        `${pageLessons}\n\nLessons delivery page ${page.index + 1}/${page.total} (no game board on this page).` +
        '\n\nThis page delivers lesson guidance only. Return ONE ManagerResponse JSON with wageringPass: true, picks: [], winProbability: null, criticApproved: false, ui_title: "Lessons only", summary: "lessons page only", scorecards: [], components: [], and a clear reason.'
      );
    }
    const boardPage = renderScorecardManagerBoardPage(
      {
        headersText: page.headersText,
        dossierText: page.dossierText,
        eventIds: page.eventIds,
        index: page.index,
        total: page.total,
      },
      { boardContextOnly: true },
    );
    return `${pageLessons}\n\n${boardPage}`;
  };

  return fitSeatContent({
    provider,
    model,
    kind: 'manager',
    systemInstruction: raw.systemInstruction,
    prompt: raw.prompt,
    paging: {
      headers,
      entries,
      pagedSystemInstruction: pagedSystem,
      blockOnlySystemInstruction: LESSON_ONLY_MANAGER_SYSTEM_INSTRUCTION,
      blockOnlySuffix: '',
      maxPages: MAX_SLATE_EVENTS,
      maxGamesPerPage: MAX_SLATE_EVENTS,
      headerOptionsLimit: 0,
      toolSchemaChars: 2,
      dossierCharReserve: 96,
      ...(lessons
        ? {
            requiredBlock: {
              name: 'lessons',
              text: lessons,
              split: splitLessonsPromptBlock,
            },
          }
        : {}),
      composePrompt,
    },
  });
}
