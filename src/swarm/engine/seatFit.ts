import { TokenEstimator } from '../compression/tokenEstimator.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import { FULL_SLATE_PAGE_MAX_CALLS, planFullSlatePages } from './fullSlatePaging.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import {
  getModelCapabilities,
  type ModelCapabilities,
} from '../capabilityRegistry.ts';

export type SeatFitStrategy = 'none' | 'paged' | 'trimmed' | 'paged_trimmed' | 'unfit';

/** Exact seat-record fit shape. */
export interface SeatFitRecord {
  strategy: SeatFitStrategy;
  droppedBlocks: string[];
  pages: number;
  originalChars: number;
  sentChars: number;
}

export type SeatFitKind = 'analyst' | 'critic' | 'manager';

export class SeatContentFitError extends Error {
  readonly code = 'seat_content_unfit_for_model';
  readonly provider: string;
  readonly model: string;
  readonly fit: SeatFitRecord;
  constructor(provider: string, model: string, fit: SeatFitRecord, detail?: string) {
    super(`seat_content_unfit_for_model: ${provider}/${model || 'default'}${detail ? ` (${detail})` : ''}`);
    this.name = 'SeatContentFitError';
    this.provider = provider;
    this.model = model;
    this.fit = fit;
  }
}

export interface SeatFitBounds {
  maxPromptChars: number;
  maxInputTokens?: number;
}

export interface SeatFitPage {
  index: number;
  total: number;
  eventIds: string[];
  systemInstruction: string;
  prompt: string;
}

export interface SeatFitPagingExtras {
  /** Per-page replacement for the required block (empty string omits it on this page). */
  requiredBlockText?: string;
  /** Page number inside the split required block. */
  requiredBlockPage?: { index: number; total: number };
  /** True for a page that carries the required block only and no slate/board rows. */
  blockOnly?: boolean;
}

export interface SeatFitRequiredBlock {
  /** Stable block name for fit records and unfit reasons (for example "lessons"). */
  name: string;
  /** Full block text; never trimmed or dropped. */
  text: string;
  /** Split the block whole at its natural boundaries into chunks <= maxChars. Returns null when unsplittable. */
  split: (text: string, maxChars: number) => string[] | null;
}

export interface SeatFitPagingInput {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  /** System instruction used only for the paged delivery (same for every model). */
  pagedSystemInstruction?: string;
  /** Compact system instruction for required-block-only pages (no slate/board context). */
  blockOnlySystemInstruction?: string;
  /** Text appended to every paged prompt after planning (included in the fit budget). */
  suffix?: string;
  /** Suffix for required-block-only pages; defaults to `suffix`, empty omits it. */
  blockOnlySuffix?: string;
  /** Extra budget held back for a one-shot repair note (not sent initially). */
  repairReserveText?: string;
  maxPages?: number;
  maxGamesPerPage?: number;
  headerOptionsLimit?: number;
  dossierCharReserve?: number;
  toolSchemaChars?: number;
  /** Blocks already dropped while preparing the paged delivery (recorded in fit). */
  droppedBlocks?: string[];
  /** Block that must reach the seat whole; paged at boundaries when it cannot fit with slate pages. */
  requiredBlock?: SeatFitRequiredBlock;
  composePrompt: (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }, extras?: SeatFitPagingExtras) => string;
}

export interface SeatTrimStep {
  name: string;
  apply: (prompt: string) => string;
}

export interface FitSeatContentInput {
  provider: string;
  model?: string;
  kind: SeatFitKind;
  systemInstruction: string;
  prompt: string;
  paging?: SeatFitPagingInput;
  trimSteps?: SeatTrimStep[];
}

export interface FitSeatContentResult {
  fits: boolean;
  fit: SeatFitRecord;
  capabilities: ModelCapabilities;
  bounds: SeatFitBounds;
  /** The model-agnostic request before fitting. */
  requestSystemInstruction: string;
  requestPrompt: string;
  /** First (or only) prompt after fitting. */
  systemInstruction: string;
  prompt: string;
  pages: SeatFitPage[];
  unfitReason?: string;
}

export function getSeatFitBounds(
  provider: string,
  model: string | undefined,
  kind: SeatFitKind,
): SeatFitBounds {
  const caps = getModelCapabilities(provider, model);
  if (kind === 'manager') {
    return {
      maxPromptChars: caps.managerPromptChars,
      maxInputTokens: caps.managerInputTokens,
    };
  }
  if (kind === 'critic') {
    return {
      maxPromptChars: caps.maxPromptChars,
      maxInputTokens: caps.criticInputTokens ?? caps.maxInputTokens,
    };
  }
  return {
    maxPromptChars: caps.maxPromptChars,
    maxInputTokens: caps.seatInputTokens,
  };
}

export function seatContentFits(
  systemInstruction: string,
  prompt: string,
  bounds: SeatFitBounds,
): boolean {
  const chars = systemInstruction.length + prompt.length;
  if (chars > bounds.maxPromptChars) return false;
  if (typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0) {
    const payload = systemInstruction ? `${systemInstruction}\n${prompt}` : prompt;
    if (TokenEstimator.estimatePayloadTokens(payload) > bounds.maxInputTokens) return false;
  }
  return true;
}

type BlockKind =
  | 'contract'
  | 'lessons'
  | 'snapshot_context'
  | 'analyst_scorecards'
  | 'critic_scorecard'
  | 'cited_rows'
  | 'slate_content'
  | 'other';

function classifyPromptBlock(block: string): BlockKind {
  const head = block.trimStart();
  if (/^(?:Jarvis Shadow Lessons|Lessons:)/i.test(head)) return 'lessons';
  if (/^Snapshot Context:/i.test(head)) return 'snapshot_context';
  if (/^Analyst scorecards\b/i.test(head)) return 'analyst_scorecards';
  if (/^Critic scorecard:/i.test(head)) return 'critic_scorecard';
  if (/^Analyst shortlist\b/i.test(head)) return 'cited_rows';
  if (/^(?:Full Slate Part\b|Game Slate:|Unified Matchup Dossier:|Full Board \(all games\b|=== GAME DOSSIER:)/i.test(head)) {
    return 'slate_content';
  }
  if (
    /^(?:Task:|<user_task>|Output & Slate Contract:|Role Emphasis\b|Critic task\b|CRITIC VERDICT OUTPUT FORMAT|OUTPUT FORMAT|Rules:|Audit each enumerated|Respond with|Return (?:only )?JSON)/i.test(head)
  ) {
    return 'contract';
  }
  return 'other';
}

function fitByTrim(params: {
  systemInstruction: string;
  prompt: string;
  bounds: SeatFitBounds;
  trimSteps?: SeatTrimStep[];
}): { prompt: string; fits: boolean; droppedBlocks: string[] } {
  let current = params.prompt;
  const dropped: string[] = [];
  const markDropped = (name: string) => {
    if (name && !dropped.includes(name)) dropped.push(name);
  };
  const fits = () => seatContentFits(params.systemInstruction, current, params.bounds);
  if (fits()) return { prompt: current, fits: true, droppedBlocks: dropped };

  // Only explicit, marking trimmers may change the prompt here. Blocks are never
  // dropped silently: paging must deliver them, or the fit fails with a named reason.
  for (const step of params.trimSteps || []) {
    const next = step.apply(current);
    if (next !== current) {
      current = next;
      markDropped(step.name);
    }
    if (fits()) return { prompt: current, fits: true, droppedBlocks: dropped };
  }

  return { prompt: current, fits: false, droppedBlocks: dropped };
}

function unfitBlockDetail(
  systemInstruction: string,
  prompt: string,
  bounds: SeatFitBounds,
): string {
  const sys = String(systemInstruction || '');
  const body = String(prompt || '');
  const blocks = body
    .split(/\n\n/)
    .map((text) => text.trim())
    .filter(Boolean)
    .map((text) => ({ kind: classifyPromptBlock(text), size: text.length }));
  const largest = [...blocks].sort((a, b) => b.size - a.size)[0];
  if (sys.length >= bounds.maxPromptChars || (largest && sys.length > largest.size && sys.length >= bounds.maxPromptChars * 0.8)) {
    return `block=system_instruction size=${sys.length} chars`;
  }
  if (!largest) return `block=prompt size=${body.length} chars`;
  const name = largest.kind === 'other' ? 'context' : largest.kind;
  return `block=${name} size=${largest.size} chars`;
}

interface RequiredBlockFitOutcome {
  pages?: SeatFitPage[];
  reason?: string;
}

function fitRequiredBlockPages(params: {
  bounds: SeatFitBounds;
  paging: SeatFitPagingInput;
  required: SeatFitRequiredBlock;
  pagedSystem: string;
  suffix: string;
  reservedSuffix: string;
}): RequiredBlockFitOutcome {
  const { bounds, paging, required, pagedSystem, suffix, reservedSuffix } = params;
  const headers = Array.isArray(paging.headers) ? paging.headers : [];
  const entries = paging.entries || [];
  const toolSchemaChars = paging.toolSchemaChars ?? 2;
  const maxGamesPerPage = paging.maxGamesPerPage ?? 7;
  const headerOptionsLimit = paging.headerOptionsLimit ?? 0;
  const blockOnlySystem = paging.blockOnlySystemInstruction ?? pagedSystem;
  const blockOnlySuffix = paging.blockOnlySuffix ?? suffix;
  const emptyPage = (index = 0, total = 1) => ({
    headersText: '',
    dossierText: '',
    eventIds: [],
    index,
    total,
  });
  const failReason = (detail: string) =>
    `block "${required.name}" size=${required.text.length} chars cannot fit provider limit ${bounds.maxPromptChars} chars after paging (${detail})`;

  const probePage = emptyPage(98, 99);
  const probeNoBlock = paging.composePrompt(probePage, {
    requiredBlockText: '',
    requiredBlockPage: { index: 98, total: 99 },
    blockOnly: true,
  });
  const probeOneChar = paging.composePrompt(probePage, {
    requiredBlockText: 'x',
    requiredBlockPage: { index: 98, total: 99 },
    blockOnly: true,
  });
  const wrapperChars = Math.max(0, probeOneChar.length - probeNoBlock.length - 1);
  // Lesson-only pages use a compact system instruction and no slate suffix, so the
  // greedy lesson splitter gets the full provider budget and fills each page.
  const maxBlockCharsBase =
    bounds.maxPromptChars -
    blockOnlySystem.length -
    toolSchemaChars -
    blockOnlySuffix.length -
    probeNoBlock.length -
    wrapperChars -
    8;
  if (maxBlockCharsBase < 1) {
    return { reason: failReason('no page space remains for lesson pages') };
  }

  let chunks: string[] | null = null;
  let maxBlockChars = maxBlockCharsBase;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = required.split(required.text, maxBlockChars);
    if (!candidate || candidate.length === 0) {
      return {
        reason: failReason(
          `a single lesson unit exceeds the ${Math.max(1, maxBlockChars)} char page block budget`,
        ),
      };
    }
    let allFit = true;
    for (let index = 0; index < candidate.length; index += 1) {
      const probe = paging.composePrompt(probePage, {
        requiredBlockText: candidate[index]!,
        requiredBlockPage: { index, total: candidate.length },
        blockOnly: true,
      });
      if (!seatContentFits(blockOnlySystem, `${probe}${blockOnlySuffix}`, bounds)) {
        allFit = false;
        break;
      }
    }
    if (allFit) {
      chunks = candidate;
      break;
    }
    maxBlockChars = Math.floor(maxBlockChars * 0.85);
    if (maxBlockChars < 160) break;
  }
  if (!chunks) {
    return { reason: failReason(`split lesson pages still exceed the ${bounds.maxPromptChars} char limit`) };
  }

  type PlannedEntry =
    | {
        kind: 'block';
        chunkIndex: number;
        chunk: string;
        slate?: { headersText: string; dossierText: string; eventIds: string[] };
      }
    | {
        kind: 'slate';
        headersText: string;
        dossierText: string;
        eventIds: string[];
      };

  const planned: PlannedEntry[] = [];
  let cursor = 0;
  const inputTokens = typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0
    ? { maxInputTokens: bounds.maxInputTokens }
    : {};
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex]!;
    let attached: { headersText: string; dossierText: string; eventIds: string[] } | undefined;
    if (cursor < headers.length) {
      const localCompose = (page: {
        headersText: string;
        dossierText: string;
        eventIds: string[];
        index: number;
        total: number;
      }) =>
        paging.composePrompt(page, {
          requiredBlockText: chunk,
          requiredBlockPage: { index: chunkIndex, total: chunks!.length },
          blockOnly: false,
        });
      // Greedily attach the most games that fit beside this lesson chunk.
      const maxAttach = Math.min(maxGamesPerPage, headers.length - cursor);
      for (let count = maxAttach; count >= 1; count -= 1) {
        const one = planFullSlatePages({
          headers: headers.slice(cursor, cursor + count),
          entries,
          systemInstruction: pagedSystem,
          maxPromptChars: Math.max(1, bounds.maxPromptChars - 16),
          ...inputTokens,
          maxPages: 1,
          maxGamesPerPage: count,
          headerOptionsLimit,
          toolSchemaChars,
          ...(paging.dossierCharReserve !== undefined ? { dossierCharReserve: paging.dossierCharReserve } : {}),
          reservedSuffix,
          composePrompt: localCompose,
        });
        if (one && one.pages.length === 1 && one.pages[0]!.eventIds.length === count) {
          const page = one.pages[0]!;
          attached = { headersText: page.headersText, dossierText: page.dossierText, eventIds: page.eventIds };
          cursor += count;
          break;
        }
      }
    }
    planned.push({ kind: 'block', chunkIndex, chunk, ...(attached ? { slate: attached } : {}) });
  }

  const remaining = headers.slice(cursor);
  if (remaining.length > 0) {
    const remainingCompose = (page: {
      headersText: string;
      dossierText: string;
      eventIds: string[];
      index: number;
      total: number;
    }) =>
      paging.composePrompt(page, {
        requiredBlockText: '',
        requiredBlockPage: { index: 0, total: 1 },
        blockOnly: false,
      });
    const rest = planFullSlatePages({
      headers: remaining,
      entries,
      systemInstruction: pagedSystem,
      maxPromptChars: Math.max(1, bounds.maxPromptChars - 16),
      ...inputTokens,
      maxPages: paging.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS,
      maxGamesPerPage,
      headerOptionsLimit,
      toolSchemaChars,
      ...(paging.dossierCharReserve !== undefined ? { dossierCharReserve: paging.dossierCharReserve } : {}),
      reservedSuffix,
      composePrompt: remainingCompose,
    });
    if (!rest || rest.pages.length === 0) {
      const byId = new Map(entries.map((entry) => [entry.eventId, entry]));
      const slateChars = remaining.reduce(
        (sum, header) => sum + JSON.stringify(byId.get(header.eventId) || header).length,
        0,
      );
      return {
        reason: `block "slate_content" size=${slateChars} chars cannot fit provider limit ${bounds.maxPromptChars} chars after paging`,
      };
    }
    for (const page of rest.pages) {
      planned.push({
        kind: 'slate',
        headersText: page.headersText,
        dossierText: page.dossierText,
        eventIds: page.eventIds,
      });
    }
  }

  const total = planned.length;
  const pages: SeatFitPage[] = [];
  for (let index = 0; index < planned.length; index += 1) {
    const item = planned[index]!;
    let prompt: string;
    let eventIds: string[];
    if (item.kind === 'block') {
      eventIds = item.slate?.eventIds || [];
      if (item.slate) {
        prompt = paging.composePrompt(
          {
            headersText: item.slate.headersText,
            dossierText: item.slate.dossierText,
            eventIds,
            index,
            total,
          },
          {
            requiredBlockText: item.chunk,
            requiredBlockPage: { index: item.chunkIndex, total: chunks.length },
            blockOnly: false,
          },
        );
      } else {
        prompt = paging.composePrompt(emptyPage(index, total), {
          requiredBlockText: item.chunk,
          requiredBlockPage: { index: item.chunkIndex, total: chunks.length },
          blockOnly: true,
        });
      }
    } else {
      eventIds = item.eventIds;
      prompt = paging.composePrompt(
        {
          headersText: item.headersText,
          dossierText: item.dossierText,
          eventIds,
          index,
          total,
        },
        { requiredBlockText: '', requiredBlockPage: { index: 0, total: 1 }, blockOnly: false },
      );
    }
    const isBlockOnly = item.kind === 'block' && !item.slate;
    const page: SeatFitPage = {
      index,
      total,
      eventIds,
      systemInstruction: isBlockOnly ? blockOnlySystem : pagedSystem,
      prompt: `${prompt}${isBlockOnly ? blockOnlySuffix : suffix}`,
    };
    if (!seatContentFits(page.systemInstruction, page.prompt, bounds)) {
      return { reason: failReason(`page ${index + 1}/${total} still exceeds the ${bounds.maxPromptChars} char limit`) };
    }
    pages.push(page);
  }
  return { pages };
}

export function fitSeatContent(input: FitSeatContentInput): FitSeatContentResult {
  const capabilities = getModelCapabilities(input.provider, input.model);
  const bounds = getSeatFitBounds(input.provider, input.model, input.kind);
  const requestSystemInstruction = input.systemInstruction || '';
  const requestPrompt = input.prompt || '';
  const originalChars = requestSystemInstruction.length + requestPrompt.length;
  const base: Omit<FitSeatContentResult, 'fits' | 'fit' | 'systemInstruction' | 'prompt' | 'pages'> = {
    capabilities,
    bounds,
    requestSystemInstruction,
    requestPrompt,
  };

  const singlePage = (systemInstruction: string, prompt: string, eventIds: string[] = []): SeatFitPage[] => [{
    index: 0,
    total: 1,
    eventIds,
    systemInstruction,
    prompt,
  }];

  if (seatContentFits(requestSystemInstruction, requestPrompt, bounds)) {
    return {
      ...base,
      fits: true,
      fit: {
        strategy: 'none',
        droppedBlocks: [],
        pages: 1,
        originalChars,
        sentChars: originalChars,
      },
      systemInstruction: requestSystemInstruction,
      prompt: requestPrompt,
      pages: singlePage(requestSystemInstruction, requestPrompt, input.paging?.headers.map(h => h.eventId)),
    };
  }

  const paging = input.paging;
  const pagingHeaders = Array.isArray(paging?.headers) ? paging!.headers : [];
  const requiredBlock = paging?.requiredBlock?.text?.trim() ? paging.requiredBlock : undefined;
  if (paging && (pagingHeaders.length > 0 || requiredBlock)) {
    const pagedSystem = paging.pagedSystemInstruction ?? requestSystemInstruction;
    const suffix = paging.suffix ?? '';
    const repairReserveText = paging.repairReserveText ?? '';
    const reservedSuffix = `${suffix}${repairReserveText}`;
    if (pagingHeaders.length > 0) {
      const planned = planFullSlatePages({
        headers: pagingHeaders,
        entries: paging.entries,
        systemInstruction: pagedSystem,
        maxPromptChars: bounds.maxPromptChars,
        ...(typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0
          ? { maxInputTokens: bounds.maxInputTokens }
          : {}),
        maxPages: paging.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS,
        maxGamesPerPage: paging.maxGamesPerPage ?? 7,
        headerOptionsLimit: paging.headerOptionsLimit ?? 0,
        toolSchemaChars: paging.toolSchemaChars ?? 2,
        ...(paging.dossierCharReserve !== undefined ? { dossierCharReserve: paging.dossierCharReserve } : {}),
        reservedSuffix,
        composePrompt: paging.composePrompt,
      });
      if (planned && planned.pages.length > 0) {
        const expectedIds = pagingHeaders.map(header => header.eventId);
        const plannedIds = planned.pages.flatMap(page => page.eventIds);
        const coversAll =
          plannedIds.length === expectedIds.length &&
          plannedIds.every((id, index) => id === expectedIds[index]);
        if (coversAll) {
          const pages: SeatFitPage[] = planned.pages.map(page => ({
            index: page.index,
            total: page.total,
            eventIds: page.eventIds,
            systemInstruction: pagedSystem,
            prompt: `${page.prompt}${suffix}`,
          }));
          for (const page of pages) {
            if (!seatContentFits(page.systemInstruction, page.prompt, bounds)) {
              pages.length = 0;
              break;
            }
          }
          if (pages.length > 0) {
            const droppedBlocks = Array.from(new Set(paging.droppedBlocks || []));
            const sentChars = pages.reduce(
              (sum, page) => sum + page.systemInstruction.length + page.prompt.length,
              0,
            );
            return {
              ...base,
              fits: true,
              fit: {
                strategy: droppedBlocks.length > 0 ? 'paged_trimmed' : 'paged',
                droppedBlocks,
                pages: pages.length,
                originalChars,
                sentChars,
              },
              systemInstruction: pages[0]!.systemInstruction,
              prompt: pages[0]!.prompt,
              pages,
            };
          }
        }
      }
    }

    if (requiredBlock) {
      const requiredFit = fitRequiredBlockPages({
        bounds,
        paging,
        required: requiredBlock,
        pagedSystem,
        suffix,
        reservedSuffix,
      });
      if (requiredFit.pages && requiredFit.pages.length > 0) {
        const pages = requiredFit.pages;
        const droppedBlocks = Array.from(new Set(paging.droppedBlocks || []));
        const sentChars = pages.reduce(
          (sum, page) => sum + page.systemInstruction.length + page.prompt.length,
          0,
        );
        return {
          ...base,
          fits: true,
          fit: {
            strategy: droppedBlocks.length > 0 ? 'paged_trimmed' : 'paged',
            droppedBlocks,
            pages: pages.length,
            originalChars,
            sentChars,
          },
          systemInstruction: pages[0]!.systemInstruction,
          prompt: pages[0]!.prompt,
          pages,
        };
      }
      const reason = requiredFit.reason ||
        `block "${requiredBlock.name}" size=${requiredBlock.text.length} chars cannot fit provider limit ${bounds.maxPromptChars} chars after paging`;
      return {
        ...base,
        fits: false,
        fit: {
          strategy: 'unfit',
          droppedBlocks: [],
          pages: 1,
          originalChars,
          sentChars: 0,
        },
        systemInstruction: pagedSystem,
        prompt: requestPrompt,
        pages: singlePage(pagedSystem, requestPrompt, pagingHeaders.map(h => h.eventId)),
        unfitReason: `content_unfit_for_model:${capabilities.provider}/${capabilities.model || 'default'} (${reason}; provider_limit=${bounds.maxPromptChars} chars)`,
      };
    }
  }

  const trimmed = fitByTrim({
    systemInstruction: requestSystemInstruction,
    prompt: requestPrompt,
    bounds,
    trimSteps: input.trimSteps,
  });
  if (trimmed.fits) {
    return {
      ...base,
      fits: true,
      fit: {
        strategy: 'trimmed',
        droppedBlocks: trimmed.droppedBlocks,
        pages: 1,
        originalChars,
        sentChars: requestSystemInstruction.length + trimmed.prompt.length,
      },
      systemInstruction: requestSystemInstruction,
      prompt: trimmed.prompt,
      pages: singlePage(requestSystemInstruction, trimmed.prompt, input.paging?.headers.map(h => h.eventId)),
    };
  }

  const blockDetail = unfitBlockDetail(requestSystemInstruction, trimmed.prompt, bounds);
  const trimmedDetail = trimmed.droppedBlocks.length > 0
    ? `; trimmed=${trimmed.droppedBlocks.join(',')}`
    : '';
  return {
    ...base,
    fits: false,
    fit: {
      strategy: 'unfit',
      droppedBlocks: trimmed.droppedBlocks,
      pages: 1,
      originalChars,
      sentChars: 0,
    },
    systemInstruction: requestSystemInstruction,
    prompt: trimmed.prompt,
    pages: singlePage(requestSystemInstruction, trimmed.prompt, input.paging?.headers.map(h => h.eventId)),
    unfitReason:
      `content_unfit_for_model:${capabilities.provider}/${capabilities.model || 'default'} ` +
      `(${blockDetail}${trimmedDetail}; provider_limit=${bounds.maxPromptChars} chars)`,
  };
}
