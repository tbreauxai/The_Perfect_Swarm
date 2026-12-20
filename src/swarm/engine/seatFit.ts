import { TokenEstimator } from '../compression/tokenEstimator.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import { FULL_SLATE_PAGE_MAX_CALLS, planFullSlatePages } from './fullSlatePaging.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import {
  getModelCapabilities,
  type ModelCapabilities,
} from '../modelCapabilities.ts';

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

export interface SeatFitPagingInput {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  /** System instruction used only for the paged delivery (same for every model). */
  pagedSystemInstruction?: string;
  /** Text appended to every paged prompt after planning (included in the fit budget). */
  suffix?: string;
  /** Extra budget held back for a one-shot repair note (not sent initially). */
  repairReserveText?: string;
  maxPages?: number;
  maxGamesPerPage?: number;
  headerOptionsLimit?: number;
  dossierCharReserve?: number;
  toolSchemaChars?: number;
  /** Blocks already dropped while preparing the paged delivery (recorded in fit). */
  droppedBlocks?: string[];
  composePrompt: (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }) => string;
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
      maxInputTokens: caps.maxInputTokens,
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

const DROPPABLE_ORDER: BlockKind[] = [
  'lessons',
  'snapshot_context',
  'other',
  'cited_rows',
  'analyst_scorecards',
  'critic_scorecard',
];

function joinBlocks(blocks: string[]): string {
  return blocks.filter(block => block.trim().length > 0).join('\n\n');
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

  for (const step of params.trimSteps || []) {
    const next = step.apply(current);
    if (next !== current) {
      current = next;
      markDropped(step.name);
    }
    if (fits()) return { prompt: current, fits: true, droppedBlocks: dropped };
  }

  const blocks = current.split(/\n\n/);
  for (const kind of DROPPABLE_ORDER) {
    const kept = blocks.filter(block => classifyPromptBlock(block) !== kind);
    if (kept.length === blocks.length) continue;
    const candidate = joinBlocks(kept);
    if (!candidate.trim()) continue;
    current = candidate;
    blocks.splice(0, blocks.length, ...kept);
    markDropped(kind === 'other' ? 'context' : kind);
    if (fits()) return { prompt: current, fits: true, droppedBlocks: dropped };
  }

  // Last resort: trim tail lines of slate/dossier blocks while keeping headers and
  // contract lines. The dropped block is recorded by name.
  const slateIndexes = blocks
    .map((block, index) => (classifyPromptBlock(block) === 'slate_content' ? index : -1))
    .filter(index => index >= 0);
  for (const keepRatio of [0.75, 0.5, 0.35, 0.2, 0.1]) {
    if (slateIndexes.length === 0) break;
    const candidateBlocks = blocks.map((block, index) => {
      if (!slateIndexes.includes(index)) return block;
      const lines = block.split('\n');
      const keep = Math.max(1, Math.floor(lines.length * keepRatio));
      return lines.slice(0, keep).join('\n');
    });
    const candidate = joinBlocks(candidateBlocks);
    if (candidate === current) continue;
    current = candidate;
    markDropped('slate_tail');
    if (fits()) return { prompt: current, fits: true, droppedBlocks: dropped };
  }

  return { prompt: current, fits: false, droppedBlocks: dropped };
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
  if (paging && Array.isArray(paging.headers) && paging.headers.length > 0) {
    const pagedSystem = paging.pagedSystemInstruction ?? requestSystemInstruction;
    const suffix = paging.suffix ?? '';
    const repairReserveText = paging.repairReserveText ?? '';
    const reservedSuffix = `${suffix}${repairReserveText}`;
    const planned = planFullSlatePages({
      headers: paging.headers,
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
      const expectedIds = paging.headers.map(header => header.eventId);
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
    unfitReason: `content_unfit_for_model:${capabilities.provider}/${capabilities.model || 'default'}`,
  };
}
