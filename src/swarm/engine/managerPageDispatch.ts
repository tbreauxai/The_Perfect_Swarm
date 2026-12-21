import type { SwarmContext } from '../context.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import type { ProviderCredential } from '../types.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { isModelDead } from '../server/modelsProvider.ts';
import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from '../providers/registry.ts';
import { COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION } from './constants.ts';
import { planFullBoardPages, resolveManagerTargetBoardLimits, type FullBoardLimits } from './fullBoardContext.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';

/** One full-board page handed to the provider-aware manager dispatcher. */
export interface ManagerPageBoardSpec {
  index: number;
  total: number;
  eventIds: string[];
  headersText: string;
  dossierText: string;
}

export interface ManagerPageComposeInput {
  headersText: string;
  dossierText: string;
  eventIds: string[];
  index: number;
  total: number;
  chunkIndex?: number;
  chunkTotal?: number;
}

export type ManagerPageComposeFn = (page: ManagerPageComposeInput) => string;

/** Classifies a failure that must trigger page re-chunking for the next provider. */
export function isProviderCapOrTpmFailure(err: unknown): boolean {
  const msg = typeof err === 'string' ? err : String((err as any)?.message || err || '');
  return /prompt_exceeds_provider_limit|manager_fallback_evidence_loss|groq_short_prompt_only|skipped_tpm_wait|token budget remaining|exceeds.*(?:limit|budget|capacity)|context.*(?:length|limit)|too many tokens/i.test(msg);
}

/** True when the call failed because the prompt did not fit the target model. */
export function isPromptSizeFailure(err: unknown): boolean {
  const msg = typeof err === 'string' ? err : String((err as any)?.message || err || '');
  return /prompt_exceeds_provider_limit|too many tokens|context.*(?:length|limit)/i.test(msg);
}

export class ManagerPageBudgetError extends Error {
  readonly code = 'manager_page_budget';
  constructor(message: string) {
    super(message);
    this.name = 'ManagerPageBudgetError';
  }
}

export class ManagerChainExhaustedError extends Error {
  readonly code = 'manager_chain_exhausted';
  readonly outcome?: string;
  readonly lastError?: unknown;
  constructor(message: string, lastError?: unknown, outcome?: string) {
    super(message);
    this.name = 'ManagerChainExhaustedError';
    this.lastError = lastError;
    this.outcome = outcome;
  }
}

/** Small, provider-neutral board page prompt: the fixed framing lives in the shared system block. */
export function composePagedManagerBoardPrompt(page: ManagerPageComposeInput): string {
  const chunkLabel = page.chunkTotal && page.chunkTotal > 1
    ? ` (Chunk ${(page.chunkIndex ?? 0) + 1}/${page.chunkTotal})`
    : '';
  const dossier = page.dossierText
    ? `\n\nUnified Matchup Dossier:\n${page.dossierText}`
    : '';
  return `Full Slate Part ${page.index + 1}/${page.total}${chunkLabel}\n\nGame Slate:\n${page.headersText}${dossier}`;
}

function isPlaceholderProvider(provider: string): boolean {
  const p = String(provider || '').toLowerCase();
  return p === 'simulated' || p === 'mock' || p === 'custom-mock' || p.includes('mock') || p.includes('simulated');
}

/** Providers without a reliable system channel get the shared frame inlined; real providers get it as system. */
function providerNeedsInlineFrame(provider: string): boolean {
  return isPlaceholderProvider(provider);
}

/** Builds the provider target chain: primary + fallbacks, skipping dead/skipped targets. */
export function resolveManagerProviderTargets(managerAgent: any): ProviderCredential[] {
  const out: ProviderCredential[] = [];
  const seen = new Set<string>();
  const push = (cred: ProviderCredential | undefined | null) => {
    if (!cred || !cred.provider) return;
    const provider = String(cred.provider).toLowerCase().trim();
    if (isRemovedProvider(provider)) return;
    const modelName = String(cred.modelName || '').trim();
    const key = `${provider}::${modelName}`;
    if (seen.has(key)) return;
    if (isModelDead(provider, modelName)) return;
    if (globalProviderLimiter.getSkipReason(provider, modelName)) return;
    seen.add(key);
    out.push({ ...cred, provider, ...(modelName ? { modelName } : {}) });
  };
  const primary = typeof managerAgent?.getPrimaryCredential === 'function'
    ? managerAgent.getPrimaryCredential()
    : {
        provider: managerAgent?.provider,
        modelName: managerAgent?.modelName,
        apiKey: 'mock'
      };
  push(primary as ProviderCredential);
  const fallbacks = typeof managerAgent?.getFallbacks === 'function'
    ? managerAgent.getFallbacks()
    : (Array.isArray(managerAgent?.fallbacks) ? managerAgent.fallbacks : []);
  for (const fb of fallbacks || []) push(fb as ProviderCredential);
  return out;
}

function systemFitsTarget(system: string, limit: FullBoardLimits): boolean {
  if (!system) return true;
  if (system.length + 600 > limit.maxPromptChars) return false;
  if (typeof limit.maxInputTokens === 'number' && limit.maxInputTokens > 0) {
    if (TokenEstimator.estimatePayloadTokens(system) + 160 > limit.maxInputTokens) return false;
  }
  return true;
}

const MIN_PAGED_MANAGER_BOARD_ROOM_TOKENS = 2000;

/** Estimated input-token room left for the page board after the system instruction. */
function systemBoardRoomTokens(system: string, limit: FullBoardLimits): number {
  const charRoomTokens = Math.floor(Math.max(0, limit.maxPromptChars - system.length) / 4);
  if (typeof limit.maxInputTokens === 'number' && limit.maxInputTokens > 0) {
    const tokenRoom = Math.max(0, limit.maxInputTokens - TokenEstimator.estimatePayloadTokens(system));
    return Math.min(tokenRoom, charRoomTokens);
  }
  return charRoomTokens;
}

/**
 * Shares the fixed manager frame across pages. The full manager system is kept when it
 * fits the target and leaves enough room for page boards; tight providers (or a system
 * that nearly fills the provider cap) get the terse paged manager system plus the same frame.
 */
export function buildManagerSystemForTarget(
  target: { provider: string; modelName?: string },
  sharedFrame: string,
  baseSystemInstruction: string
): { system: string; inlineFrame: boolean } | null {
  if (providerNeedsInlineFrame(target.provider)) {
    return { system: baseSystemInstruction || '', inlineFrame: true };
  }
  const limit = resolveManagerTargetBoardLimits(target.provider, target.modelName);
  const full = [baseSystemInstruction, sharedFrame].filter(Boolean).join('\n\n');
  const compact = [COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION, sharedFrame].filter(Boolean).join('\n\n');
  const fullFits = systemFitsTarget(full, limit);
  const compactFits = systemFitsTarget(compact, limit);
  if (fullFits && compactFits) {
    const fullRoom = systemBoardRoomTokens(full, limit);
    const compactRoom = systemBoardRoomTokens(compact, limit);
    if (compactRoom > fullRoom && fullRoom < MIN_PAGED_MANAGER_BOARD_ROOM_TOKENS) {
      return { system: compact, inlineFrame: false };
    }
  }
  if (fullFits) return { system: full, inlineFrame: false };
  if (compactFits) return { system: compact, inlineFrame: false };
  return null;
}

/** Cap on one manager page so a hung/failed page cannot consume the whole shared deadline. */
export const MANAGER_PAGE_MAX_DEADLINE_MS = 45_000;
/** Deadline reserved for each manager page after the current one. */
export const MANAGER_PAGE_DEADLINE_RESERVE_MS = 20_000;

export interface ManagerPageDispatchInput {
  managerAgent: any;
  context: SwarmContext;
  runConfig: Record<string, any>;
  sharedFrame: string;
  baseSystemInstruction?: string;
  pages: ManagerPageBoardSpec[];
  allHeaders: GameHeader[];
  allEntries: UnifiedGameDossierEntry[];
  composePrompt: ManagerPageComposeFn;
  runCall: (
    managerAgent: any,
    prompt: string,
    context: SwarmContext,
    config: Record<string, any>,
    options?: { perCallTimeoutMs?: number; totalTimeoutMs?: number }
  ) => Promise<any>;
  totalTimeBudgetMs?: number;
  perCallTimeoutMs?: number;
  label?: string;
}

export interface ManagerPageDispatchResult {
  responses: any[];
  pagesCompleted: number;
  providersUsed: string[];
}

/**
 * Dispatches manager pages target-by-target. Before each call the page is chunked to
 * the target model's capability limits. Prompt-size failures re-chunk the same target;
 * only hard provider failures move the page to the next fallback target.
 * Provider failures share a per-pass retry budget so one bad page cannot end the run.
 */
export async function dispatchManagerPagesByProvider(
  input: ManagerPageDispatchInput
): Promise<ManagerPageDispatchResult> {
  const pages = Array.isArray(input.pages) ? input.pages.filter(p => p && p.eventIds.length > 0) : [];
  if (pages.length === 0) return { responses: [], pagesCompleted: 0, providersUsed: [] };
  const targets = resolveManagerProviderTargets(input.managerAgent);
  if (targets.length === 0) {
    input.context.addEvent({
      agentRole: input.managerAgent?.role || 'Manager Node',
      action: 'Manager Chain Exhausted',
      modelName: 'Local/ManagerChain',
      prompt: `No manager provider target remains (${NO_REMAINING_PROVIDER_OUTCOME}).`,
      output: { outcome: NO_REMAINING_PROVIDER_OUTCOME, reason: NO_REMAINING_PROVIDER_OUTCOME },
      durationMs: 0
    });
    throw new ManagerChainExhaustedError(`Manager Chain Exhausted: ${NO_REMAINING_PROVIDER_OUTCOME}: no available provider target for full-board pages`, undefined, NO_REMAINING_PROVIDER_OUTCOME);
  }
  const originalSystem = typeof input.managerAgent?.getSystemInstruction === 'function'
    ? input.managerAgent.getSystemInstruction()
    : undefined;
  const baseSystem = input.baseSystemInstruction
    || originalSystem
    || (typeof input.managerAgent?.getSystemInstruction === 'function' ? input.managerAgent.getSystemInstruction() : '')
    || '';
  const sharedDeadline = Date.now() + (input.totalTimeBudgetMs ?? Math.max(90_000, pages.length * 25_000));
  const headerById = new Map((input.allHeaders || []).map(h => [h.eventId, h]));
  const entryById = new Map((input.allEntries || []).map(e => [e.eventId, e]));
  const excludedTargets = new Set<string>();
  const providerFailures = new Map<string, number>();
  // Shared across pages: a provider that fails twice in this manager pass is skipped
  // for the remaining pages so one bad page cannot burn the retry budget for all pages.
  const maxFailuresPerProvider = 2;
  const responses: any[] = [];
  const providersUsed = new Set<string>();
  let lastError: unknown = null;
  let pagesCompleted = 0;

  const targetKey = (t: { provider: string; modelName?: string }): string =>
    `${String(t.provider || '').toLowerCase()}::${String(t.modelName || '')}`;

  const planSegment = (
    eventIds: string[],
    page: ManagerPageBoardSpec,
    system: string,
    limit: FullBoardLimits
  ) => {
    const headers = eventIds
      .map(id => headerById.get(id))
      .filter((h): h is GameHeader => Boolean(h));
    if (headers.length !== eventIds.length || headers.length === 0) return null;
    const entries = eventIds
      .map(id => entryById.get(id))
      .filter((e): e is UnifiedGameDossierEntry => Boolean(e));
    return planFullBoardPages({
      headers,
      entries,
      systemInstruction: system,
      maxPromptChars: limit.maxPromptChars,
      ...(typeof limit.maxInputTokens === 'number' && limit.maxInputTokens > 0
        ? { maxInputTokens: limit.maxInputTokens }
        : {}),
      maxPages: Math.max(1, headers.length),
      maxGamesPerPage: 7,
      headerOptionsLimit: 0,
      toolSchemaChars: 2,
      dossierCharReserve: 96,
      composePrompt: chunk => input.composePrompt({
        headersText: chunk.headersText,
        dossierText: chunk.dossierText,
        eventIds: chunk.eventIds,
        index: page.index,
        total: page.total,
        chunkIndex: 0,
        chunkTotal: 1
      })
    });
  };

  try {
    for (let pageCursor = 0; pageCursor < pages.length; pageCursor++) {
      const page = pages[pageCursor]!;
      const remainingPagesAfter = Math.max(0, pages.length - pageCursor - 1);
      const sharedRemainingAtPageStart = sharedDeadline - Date.now();
      if (sharedRemainingAtPageStart <= 0) {
        throw new ManagerChainExhaustedError(
          `Manager Chain Exhausted: shared retry budget expired before page ${page.index + 1}/${page.total}`,
          lastError
        );
      }
      const reservedForRemainingPagesMs = remainingPagesAfter * MANAGER_PAGE_DEADLINE_RESERVE_MS;
      const pageBudgetMs = Math.max(0, Math.min(
        MANAGER_PAGE_MAX_DEADLINE_MS,
        sharedRemainingAtPageStart - reservedForRemainingPagesMs
      ));
      if (pageBudgetMs <= 0) {
        throw new ManagerChainExhaustedError(
          `Manager Chain Exhausted: per-page deadline guard refuses page ${page.index + 1}/${page.total}; ${sharedRemainingAtPageStart}ms shared deadline remains with ${remainingPagesAfter} page(s) reserved`,
          lastError
        );
      }
      const pageDeadlineAt = Date.now() + pageBudgetMs;
      input.context.addEvent({
        agentRole: input.managerAgent?.role || 'Manager Node',
        action: 'Manager Page Deadline Guard',
        modelName: `${input.managerAgent?.provider || 'manager'}/${input.managerAgent?.modelName || 'manager'}`,
        prompt: `Manager page ${page.index + 1}/${page.total} starts with ${sharedRemainingAtPageStart}ms shared deadline left; capping this page at ${pageBudgetMs}ms and reserving ${reservedForRemainingPagesMs}ms for ${remainingPagesAfter} remaining page(s).`,
        output: {
          page: page.index + 1,
          pages: page.total,
          sharedPlannedPages: pages.length,
          remainingDeadlineMs: sharedRemainingAtPageStart,
          pageBudgetMs,
          perPageCapMs: MANAGER_PAGE_MAX_DEADLINE_MS,
          reservedForRemainingPagesMs,
          remainingPagesAfter,
          reservePerRemainingPageMs: MANAGER_PAGE_DEADLINE_RESERVE_MS
        },
        durationMs: 0
      });
      const pageOutputs: any[] = [];
      const segments: Array<{ eventIds: string[]; targetStart: number }> = [
        { eventIds: [...page.eventIds], targetStart: 0 }
      ];
      while (segments.length > 0) {
        const segment = segments.shift()!;
        let delivered = false;
        let triedAnyTarget = false;
        for (let ti = segment.targetStart; ti < targets.length; ti++) {
          const target = targets[ti]!;
          const key = targetKey(target);
          if (excludedTargets.has(key)) continue;
          triedAnyTarget = true;
          const builtSystem = buildManagerSystemForTarget(target, input.sharedFrame, baseSystem);
          if (!builtSystem) continue;
          const limit = resolveManagerTargetBoardLimits(String(target.provider), target.modelName);
          const planned = planSegment(segment.eventIds, page, builtSystem.system, limit);
          if (!planned || !planned.plan.pages || planned.plan.pages.length === 0) continue;
          let failed = false;
          for (let ci = 0; ci < planned.plan.pages.length; ci++) {
            const chunk = planned.plan.pages[ci]!;
            const chunkTotal = planned.plan.pages.length;
            const prompt = input.composePrompt({
              headersText: chunk.headersText,
              dossierText: chunk.dossierText,
              eventIds: chunk.eventIds,
              index: page.index,
              total: page.total,
              chunkIndex: ci,
              chunkTotal
            });
            const callPrompt = builtSystem.inlineFrame && input.sharedFrame
              ? `${input.sharedFrame}\n\n${prompt}`
              : prompt;
            const callSystem = builtSystem.inlineFrame
              ? baseSystem
              : builtSystem.system;
            if (typeof input.managerAgent?.setSystemInstruction === 'function') {
              input.managerAgent.setSystemInstruction(callSystem);
            }
            const remainingMs = sharedDeadline - Date.now();
            const remainingPageMs = pageDeadlineAt - Date.now();
            if (remainingMs <= 0) {
              throw new ManagerChainExhaustedError(
                `Manager Chain Exhausted: shared retry budget expired on page ${page.index + 1}/${page.total}`,
                lastError
              );
            }
            if (remainingPageMs <= 0) {
              throw new ManagerChainExhaustedError(
                `Manager Chain Exhausted: page ${page.index + 1}/${page.total} reached its ${pageBudgetMs}ms per-page deadline cap; ${remainingMs}ms shared deadline remains for ${remainingPagesAfter} page(s)`,
                lastError
              );
            }
            const callTimeoutMs = Math.max(1, Math.min(remainingMs, remainingPageMs));
            try {
              const raw = await input.runCall(
                input.managerAgent,
                callPrompt,
                input.context,
                { ...input.runConfig, forceTarget: target },
                {
                  ...(input.perCallTimeoutMs ? { perCallTimeoutMs: input.perCallTimeoutMs } : {}),
                  totalTimeoutMs: callTimeoutMs
                }
              );
              pageOutputs.push(raw);
              providersUsed.add(String(target.provider));
            } catch (err) {
              lastError = err;
              failed = true;
              const reason = String((err as any)?.message || err || 'provider_failed');
              const promptSizeFailure = isPromptSizeFailure(err);
              const remainingIds = planned.plan.pages.slice(ci).flatMap(p => p.eventIds);
              if (promptSizeFailure) {
                // Prompt size is a fit failure, never a provider switch. Re-chunk the
                // remaining games smaller for the same provider/model.
                input.context.addEvent({
                  agentRole: input.managerAgent?.role || 'Manager Node',
                  action: 'Manager Page Re-chunk for Same Provider',
                  modelName: `${target.provider}/${target.modelName || 'manager'}`,
                  prompt: `Page ${page.index + 1}/${page.total} chunk ${ci + 1}/${chunkTotal} did not fit ${target.provider}; re-chunking ${remainingIds.length} game(s) for the same provider.`,
                  error: reason.slice(0, 240),
                  output: {
                    provider: target.provider,
                    model: target.modelName,
                    page: page.index + 1,
                    pages: page.total,
                    chunk: ci + 1,
                    chunks: chunkTotal,
                    reason: 'prompt_size_refit_same_provider',
                    remainingGames: remainingIds.length
                  },
                  durationMs: 0
                });
                if (remainingIds.length <= 1) {
                  throw new ManagerPageBudgetError(
                    `Full-board manager page does not fit ${target.provider}/${target.modelName || 'default'} after same-provider re-chunking; refusing provider switch on prompt size. (${reason.slice(0, 160)})`
                  );
                }
                const mid = Math.ceil(remainingIds.length / 2);
                segments.unshift({ eventIds: remainingIds.slice(mid), targetStart: ti });
                segments.unshift({ eventIds: remainingIds.slice(0, mid), targetStart: ti });
                break;
              }
              const capOrTpm = isProviderCapOrTpmFailure(err);
              if (capOrTpm) excludedTargets.add(key);
              const failures = (providerFailures.get(key) || 0) + 1;
              providerFailures.set(key, failures);
              if (failures >= maxFailuresPerProvider) excludedTargets.add(key);
              input.context.addEvent({
                agentRole: input.managerAgent?.role || 'Manager Node',
                action: capOrTpm ? 'Manager Page Re-chunk for Next Provider' : 'Manager Page Provider Failover',
                modelName: `${target.provider}/${target.modelName || 'manager'}`,
                prompt: `Page ${page.index + 1}/${page.total} chunk ${ci + 1}/${chunkTotal} failed on ${target.provider}; re-chunking ${planned.plan.pages.slice(ci).flatMap(p => p.eventIds).length} game(s) for the next provider.`,
                error: reason.slice(0, 240),
                output: {
                  provider: target.provider,
                  model: target.modelName,
                  page: page.index + 1,
                  pages: page.total,
                  chunk: ci + 1,
                  chunks: chunkTotal,
                  reason: capOrTpm ? 'prompt_cap_or_tpm' : 'provider_failure',
                  sharedProviderFailures: failures,
                  sharedRetryBudget: `${failures}/${maxFailuresPerProvider} for ${target.provider}`,
                  remainingDeadlineMs: Math.max(0, sharedDeadline - Date.now()),
                  pageRemainingMs: Math.max(0, pageDeadlineAt - Date.now()),
                  pageBudgetMs,
                  reservedForRemainingPagesMs,
                  remainingPagesAfter
                },
                durationMs: 0
              });
              if (pageDeadlineAt - Date.now() <= 0) {
                throw new ManagerChainExhaustedError(
                  `Manager Chain Exhausted: page ${page.index + 1}/${page.total} hit its ${pageBudgetMs}ms per-page deadline cap after ${target.provider} failed (${reason.slice(0, 120)}); ${Math.max(0, sharedDeadline - Date.now())}ms shared deadline remains for ${remainingPagesAfter} page(s)`,
                  err
                );
              }
              if (remainingIds.length > 0) {
                segments.unshift({ eventIds: remainingIds, targetStart: ti + 1 });
              }
              break;
            }
          }
          if (failed) break;
          delivered = true;
          break;
        }
        if (!delivered && segments.length === 0) {
          if (!triedAnyTarget) {
            input.context.addEvent({
              agentRole: input.managerAgent?.role || 'Manager Node',
              action: 'Manager Chain Exhausted',
              modelName: 'Local/ManagerChain',
              prompt: `No manager provider target remains for page ${page.index + 1}/${page.total} (${NO_REMAINING_PROVIDER_OUTCOME}).`,
              output: { outcome: NO_REMAINING_PROVIDER_OUTCOME, reason: NO_REMAINING_PROVIDER_OUTCOME },
              durationMs: 0
            });
            throw new ManagerChainExhaustedError(
              `Manager Chain Exhausted: ${NO_REMAINING_PROVIDER_OUTCOME}: no available provider target for full-board page ${page.index + 1}/${page.total} (${segment.eventIds.length} game(s))`,
              lastError,
              NO_REMAINING_PROVIDER_OUTCOME
            );
          }
          const reason = String((lastError as any)?.message || lastError || 'no provider could answer');
          if (/prompt_exceeds_provider_limit|no valid page plan|token budget remaining/i.test(reason)) {
            throw new ManagerPageBudgetError(
              `Full-board manager paging required but no valid page plan fit provider budget; refusing truncated manager prompt. (${reason})`
            );
          }
          throw new ManagerChainExhaustedError(`Manager Chain Exhausted: ${reason}`, lastError);
        }
      }
      responses.push(...pageOutputs);
      if (pageOutputs.length > 0) pagesCompleted++;
    }
  } finally {
    if (typeof input.managerAgent?.setSystemInstruction === 'function') {
      input.managerAgent.setSystemInstruction(originalSystem || '');
    }
  }
  return { responses, pagesCompleted, providersUsed: Array.from(providersUsed) };
}
