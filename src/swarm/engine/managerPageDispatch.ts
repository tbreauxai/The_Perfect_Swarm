import type { SwarmContext } from '../context.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import { NO_REMAINING_PROVIDER_OUTCOME } from '../providers/registry.ts';
import { COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION } from './constants.ts';
import {
  buildManagerSystemForTarget,
  planManagerFullBoardPageSegment,
  resolveManagerTargetBoardLimits,
  type FullBoardLimits,
  type ManagerPageBoardSpec,
  type ManagerPageComposeFn
} from '../promptFitPolicy.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { classifyCallFailure } from '../providers/callExecutor.ts';
import {
  evaluateSeatFailureParking,
  getSeatChainState,
  isProjectWideSiblingFailure,
  isSeatTargetParked,
  parkSeatTarget,
  recordSeatTargetFailure,
  resolveAgentTargets,
  selectSeatFailoverTarget
} from '../seatChainPolicy.ts';

/** Classifies a failure that must trigger page re-chunking for the next provider. */
export function isProviderCapOrTpmFailure(err: unknown): boolean {
  return classifyCallFailure(err).capOrTpm;
}

/** True when the call failed because the prompt did not fit the target model. */
export function isPromptSizeFailure(err: unknown): boolean {
  return classifyCallFailure(err).promptSize;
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

/** Cap on one manager page so a hung/failed page cannot consume the whole shared deadline. */
export const MANAGER_PAGE_MAX_DEADLINE_MS = 75_000;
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
  const targets = resolveAgentTargets(input.managerAgent);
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
  // Shared across pages and the manager seat: a provider/model that reaches the
  // seat failure budget is skipped for the rest of this run's manager seat.
  const managerSeatLabel = String(input.managerAgent?.id || input.managerAgent?.role || 'manager');
  const seatState = getSeatChainState(input.context, managerSeatLabel)!;
  const failureBudget = seatState.failureBudget;
  const responses: any[] = [];
  const providersUsed = new Set<string>();
  let lastError: unknown = null;
  let pagesCompleted = 0;

  const planSegment = (
    eventIds: string[],
    page: ManagerPageBoardSpec,
    system: string,
    limit: FullBoardLimits
  ) => planManagerFullBoardPageSegment({
    eventIds,
    page,
    system,
    limit,
    headerById,
    entryById,
    composePrompt: input.composePrompt
  });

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
          if (isSeatTargetParked(input.context, managerSeatLabel, target.provider, target.modelName)) continue;
          triedAnyTarget = true;
          const pageUsesOwnFrame = page.frameText !== undefined;
          const systemFrame = pageUsesOwnFrame ? '' : input.sharedFrame;
          const primaryBuilt = buildManagerSystemForTarget(target, systemFrame, baseSystem);
          if (!primaryBuilt) continue;
          const limit = resolveManagerTargetBoardLimits(String(target.provider), target.modelName);
          const systemCandidates = [primaryBuilt];
          if (!primaryBuilt.inlineFrame) {
            const compactSystem = [COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION, systemFrame].filter(Boolean).join('\n\n');
            if (!systemCandidates.some(candidate => candidate.system === compactSystem)) {
              systemCandidates.push({ system: compactSystem, inlineFrame: false });
            }
          }
          let builtSystem = primaryBuilt;
          let planned: ReturnType<typeof planSegment> = null;
          for (const candidateSystem of systemCandidates) {
            const candidatePlan = planSegment(segment.eventIds, page, candidateSystem.system, limit);
            if (candidatePlan && candidatePlan.plan.pages && candidatePlan.plan.pages.length > 0) {
              builtSystem = candidateSystem;
              planned = candidatePlan;
              break;
            }
          }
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
              chunkTotal,
              ...(page.frameText !== undefined ? { frameText: page.frameText } : {})
            });
            const pageFrame = page.frameText !== undefined ? page.frameText : input.sharedFrame;
            const callPrompt = builtSystem.inlineFrame && pageFrame
              ? `${pageFrame}\n\n${prompt}`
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
              const failure = classifyCallFailure(err, { provider: String(target.provider) });
              const promptSizeFailure = failure.promptSize;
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
              const capOrTpm = failure.capOrTpm;
              const failureRecord = recordSeatTargetFailure(seatState, target.provider, target.modelName);
              const failures = failureRecord.failures;
              const parking = evaluateSeatFailureParking({
                seatKind: 'manager',
                failure,
                capOrTpm,
                failures,
                maxFailures: failureBudget.maxFailures
              });
              if (parking.parkNow && parking.reason) {
                parkSeatTarget(input.context, managerSeatLabel, target.provider, target.modelName, parking.reason);
              }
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
                  sharedRetryBudget: `${failures}/${failureBudget.maxFailures} for ${target.provider}`,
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
                const selection = selectSeatFailoverTarget({
                  chain: targets,
                  currentIndex: ti,
                  provider: String(target.provider),
                  failure,
                  projectWideSiblingFailure: isProjectWideSiblingFailure(String(target.provider), err),
                  scope: input.context,
                  seat: managerSeatLabel,
                  modelResolver: (cand) => String(cand.modelName || '')
                });
                const nextTargetStart = selection.skipSiblingProviders.length > 0
                  ? (selection.targetIndex !== null
                      ? selection.targetIndex
                      : Math.min(targets.length, selection.nextIndex + 1))
                  : ti + 1;
                segments.unshift({ eventIds: remainingIds, targetStart: nextTargetStart });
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
