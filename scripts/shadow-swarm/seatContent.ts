import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { MAX_SLATE_EVENTS } from '../../src/swarm/contract/wireContract.ts';
import { partitionTaskAndContract } from '../../src/swarm/engine/analystExecution.ts';
import type { Blackboard } from '../../src/swarm/engine/blackboard.ts';
import {
  COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION,
  COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION,
} from '../../src/swarm/engine/constants.ts';
import {
  FULL_SLATE_PAGE_MAX_CALLS,
  MAX_REASONING_GAMES_HARD_CAP,
  MAX_REASONING_GAMES_PER_CALL,
  buildFullBoardEntries,
  buildManagerSystemForTarget,
  fitCriticPromptToProvider,
} from '../../src/swarm/promptFitPolicy.ts';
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
import {
  buildProposerShortlist,
  type ProposerShortlistResult,
} from './proposerShortlist.ts';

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

/**
 * Renders the paged proposer pickable slate from the gate-aware shortlist.
 * Every offered row is listed in R# order with no cap. Rows outside this list
 * stay in the full-board context only and are not pickable. Missing row_math
 * (shortlist bypassed) keeps the legacy full slate unchanged.
 */
function buildPagedPickableSlateBlock(shortlist: ProposerShortlistResult): string {
  if (shortlist.bypassed) return '';
  if (shortlist.offeredRowIds.length === 0) {
    return (
      'Pickable Slate (no gate-eligible rows: no_gate_eligible_rows; no row is pickable):\n(none)\n\n' +
      'Every row below is context only and NOT pickable. Do not emit any pick.'
    );
  }
  const lineByRow = new Map<string, string>();
  for (const header of shortlist.headers) {
    for (const option of header.options || []) {
      const rowId = String(option.id || '').trim().toUpperCase();
      if (!rowId) continue;
      lineByRow.set(
        rowId,
        // The matchup is already in the Game Slate header and dossier on the page;
        // keep the offered line to row id, event id, and pick label so several
        // whole events fit on each page under the seat char limit.
        `${rowId} | event_id=${header.eventId} | ${option.text}`,
      );
    }
  }
  const offeredLines = shortlist.offeredRowIds
    .map((rowId) => lineByRow.get(String(rowId).trim().toUpperCase()))
    .filter((line): line is string => Boolean(line));
  if (offeredLines.length === 0) return '';
  return (
    'Pickable Slate (ONLY these gate-passing rows are offered; pick rows ONLY from this list, in R# order):\n' +
    `${offeredLines.join('\n')}\n\n` +
    'Pick ONLY row ids from the Pickable Slate above. The full board below (Game Slate, Unified Matchup Dossier Rows, Snapshot Context, and Freshness) is context only; rows outside the Pickable Slate are NOT offered and are NOT pickable.'
  );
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
  // Live DuelOdds snapshots carry extra GAME DOSSIER metadata (odds freshness,
  // venue, as-of, data gaps, long Open:* price history) that the live trigger's
  // compact unified-dossier entries do not pass to paged proposer prompts.
  // Compact those entries so page packing matches the live trigger budget.
  const isLiveSnapshotFormat = /(?:^|\n)Odds freshness:/.test(String(snapshot.data || ''));
  const entries = parseSnapshotUnifiedDossier(snapshot.data).map((entry) => {
    if (!isLiveSnapshotFormat) return entry;
    const market = String(entry.market || '');
    const compactMarket = market
      .split(/\s*\|\s*/)
      .filter((segment) => !/^Open(?:\s+(?:ML|SPR|TOT))?:/i.test(segment.trim()))
      .join(' | ');
    return {
      ...entry,
      ...(compactMarket ? { market: compactMarket } : {}),
      venue: undefined,
      asOf: undefined,
      gapNotes: undefined,
      dataGaps: undefined,
    };
  });
  const { userTask, contractBlock } = partitionTaskAndContract(snapshot.task, snapshot.userPrompt);
  const contractPrompt = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : '';
  const isQuant = isQuantSeatName(seat) || /\bquant\b/i.test(role);
  const boardFreshness = params.boardFreshness || buildSnapshotBoardFreshness(snapshot);
  const shortlist = buildProposerShortlist({ snapshot, boardFreshness });
  const pickableSlateBlock = buildPagedPickableSlateBlock(shortlist);
  // Same paged wrapper as the live trigger (analystExecution paged compose): compact
  // task section, terse role line, compact dossier, and no per-page freshness/context
  // bloat. Snapshot Context is added only on the first attempt when it still pages;
  // otherwise the compact live-trigger wrapper is used so a large board cannot
  // collapse to one trimmed page.
  const effectiveTaskText = userTask || snapshot.task;
  const taskSection = `<user_task>\n${effectiveTaskText}\n</user_task>\nSystem rules win`;
  const roleLine = isQuant
    ? `\n\nQuant lead form splits net margin health confirm steam\nNever pick 2 legs same event_id cap parlay ${headers.length}`
    : `\n\nMarket lead steam line movement confirm form health\nNever pick 2 legs same event_id cap parlay ${headers.length}`;
  const rawLessons = String(lessonsBlock || '').trim();
  const pagedContextMap = buildPagedSnapshotContextMap(snapshot);
  const composeFor = (includeSnapshotContext: boolean) => (page: {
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
    const base = `${taskSection}${contractPrompt}${roleLine}${lessonsSection}`;
    let snapshotContextSection = '';
    let freshnessSection = '';
    if (includeSnapshotContext) {
      const pageEventIds = new Set((page.eventIds || []).map((id) => String(id).toLowerCase()));
      const pageRowIds = boardFreshness.rowIds.filter((rowId) =>
        pageEventIds.has((boardFreshness.eventIdByRow.get(rowId) || '').toLowerCase())
      );
      freshnessSection = formatBoardFreshnessPrompt(boardFreshness, { rowIds: pageRowIds });
      const pageContext = pagedSnapshotContextForEvents(pagedContextMap, page.eventIds);
      const contextParts = [
        pageContext.extra,
        pageContext.gapLines.length > 0
          ? `Snapshot Data Gaps:\n${pageContext.gapLines.join('\n')}`
          : '',
      ].filter(Boolean);
      snapshotContextSection = contextParts.length > 0
        ? `\n\nSnapshot Context:\n${contextParts.join('\n\n')}`
        : '';
    }
    const pickableSection = pickableSlateBlock ? `\n\n${pickableSlateBlock}` : '';
    return (
      `${base}\n\nFull Slate Part ${page.index + 1}/${page.total}${pickableSection}\n\nGame Slate:\n${page.headersText}` +
      `${page.dossierText ? `\n\nUnified Matchup Dossier:\n${page.dossierText}` : ''}` +
      snapshotContextSection +
      freshnessSection
    );
  };

  const chainProviders = params.providers && params.providers.length > 0
    ? params.providers
    : [{ provider, model }];
  const maxPages = Math.max(
    FULL_SLATE_PAGE_MAX_CALLS,
    Math.ceil(headers.length / Math.max(1, MAX_REASONING_GAMES_PER_CALL)),
    headers.length,
  );
  const fitWithCompose = (composePrompt: ReturnType<typeof composeFor>): FitSeatContentResult => fitSeatContent({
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
      // Live trigger pages reserve no repair note during packing; repair is fitted
      // separately by fitRepairPromptForSeat so page packing matches live exactly.
      maxPages,
      maxGamesPerPage: MAX_REASONING_GAMES_HARD_CAP,
      headerOptionsLimit: 0,
      toolSchemaChars: 2,
      dossierCharReserve: 35 + 16 + (isQuant ? 7 : 15),
      preserveFullFields: true,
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

  const collapsedToSingleTrimmedPage = (result: FitSeatContentResult) =>
    headers.length > 1 && result.fit.pages === 1 && result.fit.strategy === 'trimmed';
  const acceptable = (result: FitSeatContentResult) => result.fits && !collapsedToSingleTrimmedPage(result);
  // Lessons must reach every proposer page when they fit; try the compact live
  // wrapper first with lessons so lesson content is not split onto separate pages
  // only because Snapshot Context consumed the page budget. The context wrapper
  // remains the fallback. Boards without lessons try context first so the extra
  // snapshot context still ships when it pages, then fall back to the compact
  // live-trigger wrapper so a large board cannot collapse to one trimmed page.
  const primary = fitWithCompose(composeFor(!rawLessons));
  const secondary = fitWithCompose(composeFor(Boolean(rawLessons)));
  if (acceptable(primary)) {
    if (!isLiveSnapshotFormat) return primary;
    const accepted = [primary, secondary].filter(acceptable);
    // Live trigger ranks candidate page plans by fewest pages; context is only
    // kept when it does not cost extra pages, so raw-snapshot context cannot
    // split the board into more pages than the live paging path.
    accepted.sort((a, b) => a.fit.pages - b.fit.pages);
    return accepted[0]!;
  }
  if (acceptable(secondary)) return secondary;
  const refused = collapsedToSingleTrimmedPage(primary)
    ? primary
    : collapsedToSingleTrimmedPage(secondary)
      ? secondary
      : null;
  if (refused) {
    return {
      ...refused,
      fits: false,
      fit: { ...refused.fit, strategy: 'unfit', sentChars: 0 },
      unfitReason: `content_unfit_for_model:${refused.capabilities.provider}/${refused.capabilities.model || 'default'} (paging_failed_for_${headers.length}_games: refusing_single_trimmed_page; provider_limit=${refused.bounds.maxPromptChars} chars)`,
    };
  }
  return secondary.fits ? secondary : primary;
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
