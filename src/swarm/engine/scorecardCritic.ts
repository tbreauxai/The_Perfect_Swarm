import type { Agent } from "../agent.ts";
import type { SwarmContext } from "../context.ts";
import type { SwarmEngineSettings } from "../types.ts";
import { CriticScorecardSchema, type AnalystScorecard, type CriticScorecard } from "../types.ts";
import type { SwarmStagePayload } from "./types.ts";
import {
  renderScorecardLines,
  renderCitedRows,
  type Blackboard,
} from "./blackboard.ts";
import { runScorecardSeat, scorecardV2, validateScorecard, type ScorecardSeatResult } from "./scorecard.ts";
import { clearDegradedWhere, recordDegraded } from "./partialResult.ts";
import { isCriticSeatLabel } from "../tools/criticAudit.ts";
import { partitionTaskAndContract, formatUserTaskSection } from "./analystExecution.ts";
import { parseGameHeaders } from "../context/gameHeaders.ts";
import { MAX_SLATE_EVENTS } from "../contract/wireContract.ts";
import {
  mergeCriticScorecardPages,
  pageBoardText,
  planFullBoardPages,
  resolveCriticBoardLimitCandidates,
  buildFullBoardEntries,
  promptFitsBounds,
  selectCriticPagePlan,
} from "../promptFitPolicy.ts";
import { COMPACT_BOTH_SIDES_SIGNAL_RULE, COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION } from "./constants.ts";
import { filterCriticScorecardBySideSignals } from "../tools/claimGrounding/sideSignalGuard.ts";
import { TokenEstimator } from "../compression/tokenEstimator.ts";
import {
  buildCriticLegScope,
  filterScorecardsToProposedRows,
  renderCriticLegScopeSection,
  scopeCriticScorecard,
  type CriticLegScopeData,
} from "./criticLegScope.ts";

/** The critic's seat id on the blackboard and in degraded[] (also when an analyst is borrowed as critic). */
export const CRITIC_SEAT = "critic";
export const SCORECARD_CRITIC_SYSTEM_INSTRUCTION =
  "You are the Swarm Scorecard Critic. You audit analyst scorecards against the full board and the cited row shortlist. " +
  "Name the single biggest risk for every cited row. Never invent rows or numbers. " +
  `${COMPACT_BOTH_SIDES_SIGNAL_RULE} ` +
  "Compare pick to same-game signal (line-move side and healthier team); never approve a bare \"exception\". " +
  "Reply with ONE scorecard JSON object matching the OUTPUT FORMAT in the prompt (seat, picks, edge when requested, key_risk, confidence, status, row_risks). " +
  "Do not reply with verdict-shaped JSON (criticApproved/pass/verdict). Output strict JSON only.";

/** Same pick order as the deep-analysis critic: dedicated critic, then a cross-provider analyst, then the first analyst. */
export function selectScorecardCritic(
  managerAgent: Agent,
  analysts: Agent[],
  dedicatedCriticAgent: Agent | null,
): Agent | null {
  return (
    dedicatedCriticAgent ||
    analysts.find((a) => a.provider !== managerAgent.provider) ||
    analysts[0] ||
    null
  );
}

/** The critic sees the full board (all games, prices, lines, form, injuries, movement) plus scorecards and cited rows. */
export function renderCriticPrompt(
  bb: Blackboard,
  v2: boolean = scorecardV2(),
  opts?: { legScope?: CriticLegScopeData }
): string {
  const scope = opts?.legScope;
  const { userTask, contractBlock } = partitionTaskAndContract(bb.brief);
  const contractNote = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : "";
  const controlPlaneBlock = String(bb.controlPlanePromptBlock || '').trim();
  const controlPlaneSection = controlPlaneBlock ? `\n\n${controlPlaneBlock}` : "";
  const boardSection = scope
    ? `\n\n${renderCriticLegScopeSection(scope)}`
    : (bb.board
      ? `\n\nFull Board (all games; rows, prices, lines, form, injuries, and market movement):\n${bb.board}`
      : '');
  const scorecardsForPrompt = scope ? scope.scorecards : bb.scorecards;
  const citedRowsForPrompt = scope ? scope.citedRows : bb.citedRows;
  const headerForPrompt = scope ? scope.header : bb.header;
  return `${formatUserTaskSection(userTask)}${contractNote}${controlPlaneSection}${boardSection}

Analyst scorecards (one JSON per seat, rows are table row ids):
${renderScorecardLines(scorecardsForPrompt)}

Cited rows (analyst shortlist; the full board above is authoritative):
${renderCitedRows({ citedRows: citedRowsForPrompt, ...(headerForPrompt ? { header: headerForPrompt } : {}) })}

Audit the analysts' picks against these rows and the scoped board above. One-pass triage: audit these legs once and answer once. Give your own scorecard plus one key_risk per cited row. Prefer "status":"ok" and cite the clean playable legs; use "status":"no_play" with "picks":[] only when no cited leg is playable (never a blanket no_play when a cited leg is clean). Compare every pick with the same-game signal: the side the line moved toward and the healthier team; record both sides' form, injuries, and line movement in the pick note and row key_risk. Reject a pick against the line move or injury report unless that reasoning states a concrete counter-reason; never approve a bare exception.

OUTPUT FORMAT (this overrides any other output format):
Reply with ONE JSON object and nothing else:
${v2
  ? `{"seat":"${CRITIC_SEAT}","picks":[{"row":"R12","note":"one brief phrase"}],"key_risk":"one concrete risk","confidence":0.55,"status":"ok","row_risks":[{"row":"R12","key_risk":"one concrete risk"}]}
Rules: one-pass triage; rows ONLY from Cited rows, at most 8 picks, at most 30 row_risks, no "edge" (code computes it), "confidence" 0 to 1, "status" is "ok" or "no_play".`
  : `{"seat":"${CRITIC_SEAT}","picks":[{"row":"R12","note":"one brief phrase"}],"edge":1.5,"key_risk":"one concrete risk","confidence":0.55,"status":"ok","row_risks":[{"row":"R12","key_risk":"one concrete risk"}]}
Rules: one-pass triage; rows ONLY from Cited rows, at most 8 picks, at most 30 row_risks, "edge" in percent, "confidence" 0 to 1, "status" is "ok" or "no_play".`}
JSON only.`;
}

export type CriticBlackboardEntry = NonNullable<Blackboard["critic"]>;

/** True for critic seat ids/roles, including analyst-list critics that run an early scorecard pass. */
export function isCriticScorecardLabel(label: unknown): boolean {
  const text = String(label ?? "").trim();
  return Boolean(text) && (isCriticSeatLabel(text) || /critic|\brisk\b/i.test(text));
}

/** True when a blackboard scorecard entry belongs to a critic seat. */
export function isCriticScorecardEntry(sc: any): boolean {
  if (!sc || typeof sc !== "object") return false;
  return isCriticScorecardLabel(sc.seat) || isCriticScorecardLabel(sc.role);
}

/**
 * Runs the critic once (one repair attempt on invalid output, then unstructured).
 * A critic that fails outright is marked degraded and the run continues without it (PS1).
 */
export async function runScorecardCritic(p: {
  critic: Agent;
  blackboard: Blackboard;
  context: SwarmContext;
  bypassCache: boolean;
  settings?: SwarmEngineSettings;
  onStage?: (stagePayload: SwarmStagePayload) => void;
  /** Analyst roster, used to recognize an early critic seat that may have been marked degraded. */
  analysts?: Agent[];
  /** AFTERNOON_CRITIC_LEG_SCOPE: send only the proposed legs to the critic. */
  criticPromptScope?: 'full_board' | 'proposed_legs';
}): Promise<CriticBlackboardEntry | undefined> {
  const { critic, blackboard, context, bypassCache, onStage } = p;
  critic.setSystemInstruction(SCORECARD_CRITIC_SYSTEM_INSTRUCTION);
  // A critic seat in the analyst roster can run an early scorecard pass. The stage-2
  // critic scorecard supersedes that entry, so keep the stale signal out of the critic prompt.
  const supersededCriticLabels = new Set<string>([CRITIC_SEAT]);
  const addCriticSeatLabels = (seat?: unknown, role?: unknown) => {
    const seatText = String(seat ?? "").trim();
    const roleText = String(role ?? "").trim();
    if (isCriticScorecardLabel(seatText) || isCriticScorecardLabel(roleText)) {
      if (seatText) supersededCriticLabels.add(seatText);
      if (roleText) supersededCriticLabels.add(roleText);
    }
  };
  addCriticSeatLabels((critic as any).id, critic.role);
  for (const analyst of p.analysts || []) addCriticSeatLabels((analyst as any)?.id, analyst?.role);
  for (const sc of blackboard.scorecards) {
    if (isCriticScorecardEntry(sc)) addCriticSeatLabels((sc as any).seat, (sc as any).role);
  }
  const isSupersededCriticLabel = (label: string) =>
    supersededCriticLabels.has(label) || isCriticScorecardLabel(label);
  const criticPromptBlackboard: Blackboard =
    blackboard.scorecards.some(isCriticScorecardEntry) ||
    blackboard.degraded.some((s) => isSupersededCriticLabel(String(s)))
      ? {
          ...blackboard,
          scorecards: blackboard.scorecards.filter((sc) => !isCriticScorecardEntry(sc)),
          degraded: blackboard.degraded.filter((s) => !isSupersededCriticLabel(String(s))),
        }
      : blackboard;
  let entry: CriticBlackboardEntry | undefined;
  const v2 = scorecardV2();
  const fullBoardHeaders = (blackboard.boardHeaders?.length
    ? blackboard.boardHeaders
    : parseGameHeaders(criticPromptBlackboard.board || criticPromptBlackboard.brief)
  ).slice(0, MAX_SLATE_EVENTS);
  const fullBoardEntries = blackboard.boardEntries?.length
    ? blackboard.boardEntries
    : buildFullBoardEntries(fullBoardHeaders, []);
  const rowToEventId = new Map<string, string>();
  for (const header of fullBoardHeaders) {
    for (const option of header.options || []) {
      if (option.id) rowToEventId.set(option.id.toUpperCase(), header.eventId);
    }
  }
  const criticLimitCandidates = resolveCriticBoardLimitCandidates(critic);
  let criticLimits = criticLimitCandidates[0]!;
  const legScope = p.criticPromptScope === 'full_board'
    ? null
    : buildCriticLegScope(criticPromptBlackboard, fullBoardHeaders, fullBoardEntries, {
        useTopPassAuditFallback: true,
      });
  const singlePrompt = renderCriticPrompt(criticPromptBlackboard, v2, legScope ? { legScope } : undefined);
  if (legScope) {
    const baselineChars = renderCriticPrompt(criticPromptBlackboard, v2).length;
    context.addEvent({
      agentRole: critic.role,
      action: "Critic Prompt Scoped to Proposed Legs",
      modelName: `${critic.provider} / ${critic.modelName}`,
      prompt: `Critic prompt ${baselineChars} -> ${singlePrompt.length} chars; ${legScope.legs.length} proposed leg(s) from ${fullBoardHeaders.length} board game(s); no full board sent.`,
      output: {
        promptCharsBefore: baselineChars,
        promptCharsAfter: singlePrompt.length,
        proposedLegs: legScope.legs.length,
        proposedRows: legScope.rowIds,
        boardGames: fullBoardHeaders.length,
      },
      durationMs: 0,
    });
  }
  const promptFitsLimits = (limits: typeof criticLimits): boolean =>
    promptFitsBounds({
      systemInstruction: SCORECARD_CRITIC_SYSTEM_INSTRUCTION,
      prompt: singlePrompt,
      bounds: {
        maxPromptChars: limits.maxPromptChars,
        ...(limits.maxInputTokens !== undefined ? { maxInputTokens: limits.maxInputTokens } : {}),
      },
    });
  let singlePromptFits = false;
  for (const limits of criticLimitCandidates) {
    if (promptFitsLimits(limits)) {
      criticLimits = limits;
      singlePromptFits = true;
      break;
    }
  }

  const buildPageBlackboard = (eventIds: string[], pageIndex: number) => {
    const eventSet = new Set(eventIds);
    const pageRows = new Set<string>();
    for (const header of fullBoardHeaders) {
      if (!eventSet.has(header.eventId)) continue;
      for (const option of header.options || []) {
        if (option.id) pageRows.add(option.id.toUpperCase());
      }
    }
    const filterCardPicks = (picks: any[]) =>
      (Array.isArray(picks) ? picks : []).filter(pick => {
        const row = String(pick?.row || pick?.rowId || pick?.id || pick || '').trim().toUpperCase();
        if (pageRows.has(row)) return true;
        const eventId = String(pick?.event_id || pick?.eventId || '').trim();
        if (eventId && eventSet.has(eventId)) return true;
        const mapped = rowToEventId.get(row);
        return Boolean(mapped && eventSet.has(mapped));
      });
    const scorecards = criticPromptBlackboard.scorecards.flatMap(sc => {
      if ((sc as any).unstructured) return [];
      const card = sc as AnalystScorecard & { role?: string; chunk?: number };
      const picks = filterCardPicks(card.picks || []);
      const parlayRows = filterCardPicks((card.parlay?.rows || []).map(row => ({ row }))).map(
        (pick: any) => String(pick.row || pick).toUpperCase()
      );
      if (picks.length === 0 && parlayRows.length === 0) return [];
      return [{
        ...(sc as any),
        picks,
        ...(card.parlay && parlayRows.length > 0
          ? { parlay: { ...card.parlay, rows: parlayRows } }
          : { parlay: undefined }),
      }];
    });
    const citedRows = criticPromptBlackboard.citedRows.filter(row => {
      const mapped = rowToEventId.get(String(row.row || '').toUpperCase());
      if (mapped) return eventSet.has(mapped);
      return pageIndex === 0;
    });
    const hasCitedRows = citedRows.some(row => rowToEventId.has(String(row.row || '').toUpperCase()));
    const pageBlackboard: Blackboard = {
      ...criticPromptBlackboard,
      scorecards: scorecards as Blackboard["scorecards"],
      citedRows,
      ...(citedRows.length > 0 && criticPromptBlackboard.header
        ? { header: criticPromptBlackboard.header }
        : { header: undefined }),
    };
    return { blackboard: pageBlackboard, hasCitedRows };
  };

  const scopeEventIds = legScope
    ? new Set(legScope.legs.map((leg) => leg.eventId).filter((id): id is string => Boolean(id)))
    : null;
  const pagingHeaders = scopeEventIds
    ? fullBoardHeaders.filter((header) => scopeEventIds.has(header.eventId))
    : fullBoardHeaders;
  const pagingEntries = scopeEventIds
    ? fullBoardEntries.filter((entry) => scopeEventIds.has(entry.eventId))
    : fullBoardEntries;
  const pagingEventIds = new Set(pagingHeaders.map((header) => header.eventId));
  // Every proposed leg must reach the critic on some page. A leg whose event is missing
  // from the paging headers (or has no mapped event) rides on page 1 instead of vanishing.
  const pageLegScope = (pageEventIds: string[], pageIndex: number): CriticLegScopeData | undefined => {
    if (!legScope) return undefined;
    const eventSet = new Set(pageEventIds);
    const legs = legScope.legs.filter((leg) => {
      if (leg.eventId && eventSet.has(leg.eventId)) return true;
      if (pageIndex !== 0) return false;
      return !leg.eventId || !pagingEventIds.has(leg.eventId);
    });
    const rowIds = legs.map((leg) => leg.row);
    const rowSet = new Set(rowIds);
    const citedRows = legScope.citedRows.filter((cited) =>
      rowSet.has(String(cited?.row || '').trim().toUpperCase())
    );
    return {
      rowIds,
      legs,
      scorecards: filterScorecardsToProposedRows(legScope.scorecards, rowIds),
      citedRows,
      ...(citedRows.length > 0 && legScope.header ? { header: legScope.header } : {}),
    };
  };
  let pagedCriticPlan: ReturnType<typeof planFullBoardPages> = null;
  let pagedCriticSystem = SCORECARD_CRITIC_SYSTEM_INSTRUCTION;
  if (pagingHeaders.length > 0 && !singlePromptFits) {
    const systemCandidates = [
      SCORECARD_CRITIC_SYSTEM_INSTRUCTION,
      COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION,
    ].filter((value, index, all) => Boolean(value) && all.indexOf(value) === index);
    // Try every usable critic target: a tight fallback (e.g. Groq 5,600 chars) can
    // fail to fit the fixed frame while a larger free provider (22k-28k) can page it.
    const selected = selectCriticPagePlan({
      candidates: criticLimitCandidates,
      systemCandidates: () => systemCandidates,
      relaxFlags: [false],
      attempt: (limits, systemInstruction) => {
        const planned = planFullBoardPages({
          headers: pagingHeaders,
          entries: pagingEntries,
          systemInstruction,
          maxPromptChars: limits.maxPromptChars,
          ...(limits.maxInputTokens !== undefined
            ? { maxInputTokens: limits.maxInputTokens }
            : {}),
          maxPages: MAX_SLATE_EVENTS,
          maxGamesPerPage: 7,
          preserveFullFields: true,
          headerOptionsLimit: 0,
          toolSchemaChars: 2,
          composePrompt: page => {
            const pageState = buildPageBlackboard(page.eventIds, page.index);
            const pageBlackboard: Blackboard = {
              ...pageState.blackboard,
              board: pageBoardText(page.headersText, page.dossierText),
            };
            if (legScope) {
              const pageScope = pageLegScope(page.eventIds, page.index) || legScope;
              return `Full Slate Part ${page.index + 1}/${page.total}\n\n${renderCriticPrompt(pageBlackboard, v2, { legScope: pageScope })}`;
            }
            return `Full Slate Part ${page.index + 1}/${page.total}\n\n${renderCriticPrompt(pageBlackboard, v2)}`;
          },
        });
        return planned && planned.plan.pages.length > 0 ? planned : null;
      },
    });
    if (selected) {
      criticLimits = selected.candidate;
      pagedCriticPlan = selected.plan;
      pagedCriticSystem = selected.systemInstruction;
    }
  }

  const findValidEarlyCriticScorecard = (): CriticScorecard | undefined => {
    for (const sc of blackboard.scorecards) {
      if (!isCriticScorecardEntry(sc) || (sc as any).unstructured) continue;
      const { role: _role, chunk: _chunk, unstructured: _u, ...card } = sc as any;
      const validated = validateScorecard<CriticScorecard>(
        card,
        CRITIC_SEAT,
        CriticScorecardSchema,
        scorecardV2(),
        true
      );
      if (validated.ok && validated.scorecard) return validated.scorecard;
    }
    return undefined;
  };
  const reuseEarlyCriticScorecard = (early: CriticScorecard) => {
    entry = early;
    blackboard.scorecards = blackboard.scorecards.filter((sc) => !isCriticScorecardEntry(sc));
    blackboard.degraded = blackboard.degraded.filter((s) => !isSupersededCriticLabel(String(s)));
    clearDegradedWhere(context, isSupersededCriticLabel);
    context.addEvent({
      agentRole: critic.role,
      action: "Critic Scorecard Reused from Early Pass",
      modelName: `${critic.provider} / ${critic.modelName}`,
      prompt: "Stage-2 critic produced no valid scorecard; preserved the valid early critic scorecard.",
      output: { seat: CRITIC_SEAT, rowRisks: early.row_risks?.length || 0 },
      durationMs: 0,
    });
  };
  try {
    let result: ScorecardSeatResult<CriticScorecard>;
    if (pagedCriticPlan) {
      critic.setSystemInstruction(pagedCriticSystem);
      const pageResults: Array<ScorecardSeatResult<CriticScorecard>> = [];
      const pageHasCitedRows: boolean[] = [];
      for (const page of pagedCriticPlan.plan.pages) {
        const pageState = buildPageBlackboard(page.eventIds, page.index);
        pageHasCitedRows.push(pageState.hasCitedRows);
        const pageResult = await runScorecardSeat<CriticScorecard>({
          agent: critic,
          seat: CRITIC_SEAT,
          prompt: page.prompt,
          context,
          runConfig: {
            responseMimeType: "application/json",
            bypassCache,
            groqMode: "chat",
          },
          schema: CriticScorecardSchema,
        });
        pageResults.push(pageResult);
      }
      result = mergeCriticScorecardPages({
        seat: CRITIC_SEAT,
        results: pageResults,
        eventIdsByPage: pagedCriticPlan.plan.pages.map(page => page.eventIds),
        pageHasCitedRows,
        coveredEventIdsByPage: pagedCriticPlan.plan.pages.map(page => page.coveredEventIds),
      });
    } else {
      result = await runScorecardSeat<CriticScorecard>({
        agent: critic,
        seat: CRITIC_SEAT,
        prompt: singlePrompt,
        context,
        runConfig: {
          responseMimeType: "application/json",
          bypassCache,
          groqMode: "chat",
        },
        schema: CriticScorecardSchema,
      });
    }
    if (result.scorecard) {
      entry = result.scorecard;
      // The stage-2 critic scorecard is authoritative: remove superseded early critic
      // entries and clear stale critic degraded state so the final guard cannot fail
      // closed on a failure the later scorecard already recovered from.
      blackboard.scorecards = blackboard.scorecards.filter((sc) => !isCriticScorecardEntry(sc));
      blackboard.degraded = blackboard.degraded.filter((s) => !isSupersededCriticLabel(String(s)));
      clearDegradedWhere(context, isSupersededCriticLabel);
    } else {
      const early = findValidEarlyCriticScorecard();
      if (early) {
        reuseEarlyCriticScorecard(early);
      } else {
        entry = {
          seat: CRITIC_SEAT,
          unstructured: true,
          text: result.unstructured || "",
        };
      }
    }
  } catch (err: any) {
    const early = findValidEarlyCriticScorecard();
    if (early) {
      reuseEarlyCriticScorecard(early);
    } else {
      recordDegraded(context, CRITIC_SEAT);
      context.addEvent({
        agentRole: critic.role,
        action: "Scorecard Critic Failed (degraded)",
        modelName: `${critic.provider} / ${critic.modelName}`,
        prompt:
          "Critic exhausted all fallbacks; the manager runs without a critic scorecard.",
        error: err?.message || String(err),
        ...(Array.isArray(err?.providerFailures) && err.providerFailures.length > 0
          ? { output: { providerFailures: err.providerFailures } }
          : {}),
        durationMs: 0,
      });
      return undefined;
    }
  }
  if (legScope && entry && !(entry as any).unstructured) {
    entry = scopeCriticScorecard(entry as any, legScope) as CriticBlackboardEntry;
  }
  if (entry && !(entry as any).unstructured && Array.isArray((entry as any).picks)) {
    const boardText = blackboard.board || blackboard.brief || "";
    const signalFilter = filterCriticScorecardBySideSignals(entry as any, boardText, {
      headers: blackboard.boardHeaders,
    });
    if (signalFilter.applied) {
      entry = signalFilter.scorecard as CriticBlackboardEntry;
      context.addEvent({
        agentRole: critic.role,
        action: "Critic Side-Signal Guard",
        modelName: `${critic.provider} / ${critic.modelName}`,
        prompt: "Removed critic-approved rows that contradicted the same-game line/injury signal without a concrete counter-reason.",
        output: {
          removedRows: signalFilter.removedRows,
          flags: signalFilter.flags,
          violations: signalFilter.violations,
        },
        durationMs: 0,
      });
    }
  }
  try {
    onStage?.({
      stage: "critic_scorecard",
      seat: CRITIC_SEAT,
      role: critic.role,
      ...((entry as any).unstructured
        ? { unstructured: true, text: (entry as any).text }
        : { scorecard: entry }),
    });
  } catch {
    // a stream write error never fails the critic
  }
  return entry;
}
