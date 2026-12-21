import { renderHeaders, type GameHeader } from '../context/gameHeaders.ts';
import { resolveCriticPromptLimitInfo } from '../agent.ts';
import { MAX_SLATE_EVENTS } from '../contract/wireContract.ts';
import {
  buildFullBoardEntries,
  formatTightFullSlateDossier,
  planFullSlatePages,
  type FullSlatePagePlan,
  type FullSlatePlanResult,
} from './fullSlatePaging.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import type { AnalystScorecard, CriticScorecard } from '../types.ts';
import type { ScorecardSeatResult } from './scorecard.ts';
import { getModelCapabilities } from '../modelCapabilities.ts';

const GROQ_MANAGER_CAPS = getModelCapabilities('groq', 'openai/gpt-oss-120b');
export const MANAGER_FULL_BOARD_MAX_PROMPT_CHARS = 32000;
export const MANAGER_FULL_BOARD_GROQ_PROMPT_CHARS = GROQ_MANAGER_CAPS.managerPromptChars;
export const MANAGER_FULL_BOARD_GROQ_INPUT_TOKENS = GROQ_MANAGER_CAPS.managerInputTokens;

export interface FullBoardLimits {
  provider: string;
  maxPromptChars: number;
  maxInputTokens?: number;
  tokensPerMinute?: number;
}

/** Provider char + token limits for a critic seat's first usable failover target. */
export function resolveCriticBoardLimits(critic: any): FullBoardLimits {
  const fallbacks = [
    ...(typeof critic?.getFallbacks === 'function'
      ? critic.getFallbacks()
      : Array.isArray(critic?.fallbacks)
        ? critic.fallbacks
        : []),
  ] as Array<{ provider: string; modelName?: string }>;
  const info = resolveCriticPromptLimitInfo({
    provider: String(critic?.provider || ''),
    modelName: String(critic?.modelName || ''),
    fallbacks,
  });
  return {
    provider: info.provider,
    maxPromptChars: info.maxPromptChars,
    ...(info.maxInputTokens !== undefined ? { maxInputTokens: info.maxInputTokens } : {}),
  };
}

/** Manager prompt limits derived from the target model capability profile. */
export function resolveManagerTargetBoardLimits(providerRaw: string, modelName?: string): FullBoardLimits {
  const provider = String(providerRaw || '').toLowerCase().trim() || 'default';
  const caps = getModelCapabilities(provider, modelName);
  return {
    provider,
    maxPromptChars: Math.min(MANAGER_FULL_BOARD_MAX_PROMPT_CHARS, caps.managerPromptChars),
    ...(caps.managerInputTokens !== undefined ? { maxInputTokens: caps.managerInputTokens } : {}),
    ...(caps.tokensPerMinute !== undefined ? { tokensPerMinute: caps.tokensPerMinute } : {}),
  };
}

/** Manager prompt limits (Groq keeps the 18k char / 5,800 combined token guard). */
export function resolveManagerBoardLimits(managerAgent: any): FullBoardLimits {
  const provider = String(managerAgent?.provider || '').toLowerCase().trim() || 'default';
  const modelName = String(managerAgent?.modelName || '');
  return resolveManagerTargetBoardLimits(provider, modelName);
}

export function maxBoardOptions(headers: GameHeader[]): number {
  return Math.max(1, ...(headers || []).map(h => (h.options || []).length));
}

/** Full board with every header option (prices/lines) and every compact per-game dossier field. */
export function formatFullBoardCompactText(
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[]
): string {
  const boardHeaders = (headers || []).slice(0, MAX_SLATE_EVENTS);
  if (boardHeaders.length === 0) return '';
  const fullEntries = buildFullBoardEntries(boardHeaders, entries);
  const headersText = renderHeaders(boardHeaders, 1_000_000, maxBoardOptions(boardHeaders));
  const dossier = formatTightFullSlateDossier(fullEntries, 1_000_000, { includeAllPriceSegments: true });
  const dossierBlock = dossier?.text
    ? `Unified Matchup Dossier:\n${dossier.text}`
    : '';
  return [headersText, dossierBlock].filter(Boolean).join('\n\n');
}

/** Combines a planner page's headers and tight dossier into one prompt-ready board section. */
export function pageBoardText(headersText: string, dossierText: string): string {
  return [headersText, dossierText ? `Unified Matchup Dossier:\n${dossierText}` : '']
    .filter(Boolean)
    .join('\n\n');
}

export interface FullBoardPagePlanOptions {
  headers: GameHeader[];
  entries?: UnifiedGameDossierEntry[];
  systemInstruction: string;
  maxPromptChars: number;
  maxInputTokens?: number;
  maxTotalInputTokens?: number;
  maxPages?: number;
  maxGamesPerPage?: number;
  /** Keep header options on page lines; rows with prices are always in the dossier Rows. */
  headerOptionsLimit?: number;
  reservedSuffix?: string;
  toolSchemaChars?: number;
  dossierCharReserve?: number;
  composePrompt: (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }) => string;
}

/**
 * Plans consecutive pages that include every game on the board exactly once, in board order.
 * Returns null when even one game cannot fit a page under the provider budget.
 */
export function planFullBoardPages(
  opts: FullBoardPagePlanOptions
): { plan: FullSlatePlanResult; headers: GameHeader[]; entries: UnifiedGameDossierEntry[] } | null {
  const headers = (opts.headers || []).slice(0, MAX_SLATE_EVENTS);
  if (headers.length === 0) return null;
  const entries = buildFullBoardEntries(headers, opts.entries);
  const plan = planFullSlatePages({
    headers,
    entries,
    systemInstruction: opts.systemInstruction,
    maxPromptChars: opts.maxPromptChars,
    ...(opts.maxInputTokens !== undefined ? { maxInputTokens: opts.maxInputTokens } : {}),
    ...(opts.maxTotalInputTokens !== undefined ? { maxTotalInputTokens: opts.maxTotalInputTokens } : {}),
    maxPages: opts.maxPages ?? MAX_SLATE_EVENTS,
    maxGamesPerPage: opts.maxGamesPerPage ?? 7,
    headerOptionsLimit: opts.headerOptionsLimit ?? 0,
    toolSchemaChars: opts.toolSchemaChars ?? 2,
    ...(opts.reservedSuffix !== undefined ? { reservedSuffix: opts.reservedSuffix } : {}),
    ...(opts.dossierCharReserve !== undefined ? { dossierCharReserve: opts.dossierCharReserve } : {}),
    composePrompt: opts.composePrompt,
  });
  if (!plan || plan.pages.length === 0) return null;
  const pageIds = plan.pages.flatMap(page => page.eventIds);
  const expectedIds = headers.map(header => header.eventId);
  if (pageIds.length !== expectedIds.length) return null;
  const seen = new Set<string>();
  for (let i = 0; i < pageIds.length; i++) {
    if (pageIds[i] !== expectedIds[i] || seen.has(pageIds[i]!)) return null;
    seen.add(pageIds[i]!);
  }
  return { plan, headers, entries };
}

export interface CriticScorecardPageMergeInput {
  seat: string;
  results: Array<ScorecardSeatResult<CriticScorecard>>;
  eventIdsByPage: string[][];
  /** True when the page carried at least one cited analyst row to audit. */
  pageHasCitedRows?: boolean[];
  coveredEventIdsByPage?: string[][];
}

/** Merges paged CriticScorecard replies into one critic scorecard (picks + row_risks preserved). */
export function mergeCriticScorecardPages(
  input: CriticScorecardPageMergeInput
): ScorecardSeatResult<CriticScorecard> {
  const { seat, results, eventIdsByPage } = input;
  const covered = new Set<string>();
  results.forEach((result, index) => {
    const explicit = input.coveredEventIdsByPage?.[index];
    const ids = Array.isArray(explicit)
      ? explicit
      : Array.isArray(result?.coveredEventIds)
        ? result.coveredEventIds
        : [];
    for (const id of ids) {
      if (id) covered.add(String(id));
    }
  });
  const coveredEventIds = Array.from(covered);
  const repaired = results.some(result => result.repaired === true);
  const pageRows = results.map((result, index) => ({
    index,
    result,
    scorecard: result.scorecard,
    eventIds: eventIdsByPage[index]?.length ? eventIdsByPage[index]! : (result.coveredEventIds || []),
    hasCitedRows: input.pageHasCitedRows?.[index] !== false,
  }));
  const validPages = pageRows.filter(
    (page): page is typeof page & { scorecard: CriticScorecard } => Boolean(page.scorecard)
  );
  if (validPages.length === 0) {
    const unstructured = pageRows
      .map(page => page.result.unstructured || '')
      .filter(Boolean)
      .join(' ')
      .trim()
      .slice(0, 600);
    return {
      seat,
      unstructured: unstructured || 'No valid critic scorecard returned for the full board.',
      repaired,
      coveredEventIds,
      toolEvidence: '',
    };
  }
  const citedPages = validPages.filter(page => page.hasCitedRows);
  const relevantPages = citedPages.length > 0 ? citedPages : validPages;
  const confidenceOrder = [...relevantPages].sort(
    (a, b) =>
      (Number(b.scorecard.confidence) || 0) - (Number(a.scorecard.confidence) || 0) ||
      a.index - b.index
  );

  const picks: CriticScorecard['picks'] = [];
  const seenPickRows = new Set<string>();
  const maxPickCount = 8;
  let round = 0;
  while (picks.length < maxPickCount && round < maxPickCount) {
    let added = false;
    for (const page of confidenceOrder) {
      const pick = page.scorecard.picks?.[round];
      if (!pick) continue;
      const row = String(pick?.row || '').toUpperCase();
      if (!row || seenPickRows.has(row)) continue;
      seenPickRows.add(row);
      picks.push(pick);
      added = true;
      if (picks.length >= maxPickCount) break;
    }
    if (!added) break;
    round++;
  }

  const rowRisks: NonNullable<CriticScorecard['row_risks']> = [];
  const seenRiskRows = new Set<string>();
  for (const page of relevantPages) {
    for (const risk of page.scorecard.row_risks || []) {
      const row = String(risk?.row || '').toUpperCase();
      if (!row || seenRiskRows.has(row)) continue;
      seenRiskRows.add(row);
      rowRisks.push(risk);
      if (rowRisks.length >= 30) break;
    }
    if (rowRisks.length >= 30) break;
  }

  const weightTotal = relevantPages.reduce((sum, page) => sum + Math.max(1, page.eventIds.length), 0);
  const confidence =
    relevantPages.reduce(
      (sum, page) => sum + (Number.isFinite(Number(page.scorecard.confidence)) ? Math.max(0, Math.min(1, Number(page.scorecard.confidence))) : 0) * Math.max(1, page.eventIds.length),
      0
    ) / Math.max(1, weightTotal);
  const edgePages = relevantPages.filter(
    page => typeof (page.scorecard as any).edge === 'number' && Number.isFinite((page.scorecard as any).edge)
  );
  const edge = edgePages.length > 0
    ? Math.round(
        (edgePages.reduce((sum, page) => sum + Number((page.scorecard as any).edge) * Math.max(1, page.eventIds.length), 0) /
          Math.max(1, edgePages.reduce((sum, page) => sum + Math.max(1, page.eventIds.length), 0))) * 100
      ) / 100
    : undefined;
  const missingCitedPages = pageRows
    .filter(page => page.hasCitedRows && !page.scorecard)
    .map(page => `part ${page.index + 1}`);
  const risks = relevantPages
    .map(page => String(page.scorecard.key_risk || '').trim())
    .filter(Boolean);
  if (missingCitedPages.length > 0) risks.push(`${missingCitedPages.join(', ')} unparsed`);
  const keyRisk = (Array.from(new Set(risks)).join('; ') || 'Full-board split review').slice(0, 120);
  const anyOk = relevantPages.some(page => page.scorecard.status === 'ok');
  const status: CriticScorecard['status'] =
    picks.length > 0 || anyOk ? 'ok' : 'no_play';
  const scorecard: any = {
    seat,
    picks,
    ...(edge !== undefined ? { edge } : {}),
    key_risk: keyRisk,
    confidence: Math.round(confidence * 1000) / 1000,
    status,
    row_risks: rowRisks,
  };
  return {
    seat,
    scorecard: scorecard as CriticScorecard,
    repaired,
    coveredEventIds,
    toolEvidence: '',
  };
}

function parseJsonObjectReport(raw: unknown): Record<string, any> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Merges classic (verdict JSON) critic page reports; page vetoes on cited picks carry through. */
export function mergeClassicCriticPages(input: {
  results: any[];
  eventIdsByPage: string[][];
  prompts: string[];
  pageHasProposedPicks?: boolean[];
  coveredEventIdsByPage?: string[][];
}): {
  report: string;
  coveredEventIds: string[];
  toolEvidence: string;
  toolEvidenceItems: any[];
  marketToolRecords: any[];
  toolCallTrace: any[];
  finalPromptSent: string;
  rounds: number;
  toolCallsExecuted: string[];
} {
  const parsed = input.results.map(result => parseJsonObjectReport(result?.report));
  const pageEntries = parsed.map((obj, index) => ({
    index,
    obj,
    hasPicks: input.pageHasProposedPicks?.[index] === true,
  }));
  const relevant = pageEntries.filter(entry => entry.obj && (entry.hasPicks || !input.pageHasProposedPicks?.some(Boolean)));
  const objects = (relevant.length > 0 ? relevant : pageEntries.filter(entry => entry.obj)).map(entry => entry.obj!);
  const covered = new Set<string>();
  input.results.forEach((result, index) => {
    const planIds = input.coveredEventIdsByPage?.[index] ?? [];
    const resultIds = Array.isArray(result?.coveredEventIds) ? result.coveredEventIds : [];
    for (const id of [...planIds, ...resultIds]) if (id) covered.add(String(id));
  });
  const coveredEventIds = Array.from(covered);
  const toolEvidence = input.results
    .map(result => (typeof result?.toolEvidence === 'string' ? result.toolEvidence : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
  const toolEvidenceItems = input.results.flatMap(result =>
    Array.isArray(result?.toolEvidenceItems) ? result.toolEvidenceItems : []
  );
  const marketToolRecords = input.results.flatMap(result =>
    Array.isArray(result?.marketToolRecords) ? result.marketToolRecords : []
  );
  const toolCallTrace = input.results.flatMap(result =>
    Array.isArray(result?.toolCallTrace) ? result.toolCallTrace : []
  );
  const toolCallsExecuted = Array.from(
    new Set(
      input.results.flatMap(result =>
        Array.isArray(result?.toolCallsExecuted) ? result.toolCallsExecuted.map(String) : []
      )
    )
  );
  const prompts = input.prompts || [];
  const base = {
    coveredEventIds,
    toolEvidence,
    toolEvidenceItems,
    marketToolRecords,
    toolCallTrace,
    finalPromptSent: prompts[0] || '',
    rounds: Math.max(1, ...input.results.map(result => Number(result?.rounds) || 1)),
    toolCallsExecuted,
  };
  if (objects.length === 0) {
    const summary = input.results
      .map(result => String(result?.report || '').trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 2000);
    return {
      ...base,
      report: JSON.stringify({
        criticApproved: false,
        pass: false,
        verdict: summary || 'Full-board split critic returned no valid verdict.',
        flags: ['critic_split_unparsed'],
      }),
    };
  }
  if (objects.length === 1) {
    return { ...base, report: JSON.stringify(objects[0]) };
  }
  const flags = Array.from(
    new Set(objects.flatMap(obj => (Array.isArray(obj.flags) ? obj.flags.map(String) : [])))
  );
  const verdicts = objects
    .map(obj => String(obj.verdict || obj.summary || '').trim())
    .filter(Boolean);
  const scorecards = objects.flatMap(obj =>
    Array.isArray(obj.scorecards) ? obj.scorecards : []
  );
  const approved = objects.every(obj => {
    if (obj.criticApproved === false || obj.pass === false) return false;
    if (String(obj.verdict || '').trim().toLowerCase() === 'veto') return false;
    return true;
  });
  const wageringPass = approved && objects.some(obj => obj.wageringPass === true);
  const merged: Record<string, any> = {
    ...objects[0],
    criticApproved: approved,
    wageringPass,
    pass: approved,
    verdict: verdicts.join(' | ').slice(0, 1200),
    flags,
  };
  if (scorecards.length > 0) merged.scorecards = scorecards;
  return { ...base, report: JSON.stringify(merged) };
}

export interface MergeManagerResponsesOptions {
  /** Target ticket size. When set, prefer one page decision that already has this many legs. */
  targetLegs?: number;
}

function managerPickKey(pick: unknown): string {
  if (pick && typeof pick === 'object' && !Array.isArray(pick)) {
    const obj = pick as Record<string, unknown>;
    const row = obj.row ?? obj.rowId ?? obj.row_id ?? obj.id;
    if (typeof row === 'string' && row.trim()) return row.trim().toUpperCase();
    return String(obj.event_id ?? obj.eventId ?? obj.selection ?? obj.side ?? obj.pick ?? JSON.stringify(obj)).toUpperCase();
  }
  return String(pick ?? '').toUpperCase();
}

function dedupeManagerPicks(picks: unknown): any[] {
  if (!Array.isArray(picks)) return [];
  const out: any[] = [];
  const seen = new Set<string>();
  for (const pick of picks) {
    const key = managerPickKey(pick);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(pick);
  }
  return out;
}

/**
 * Merges per-page manager JSON outputs into ONE final manager decision. Pages are not
 * candidate lists: picks come from a single page decision (never a union of every page).
 * The last page with a complete target-leg ticket wins; if no page has the exact target,
 * the last non-empty page decision is kept (capped by the caller's leg contract).
 * Summaries, analyses, and UI components from every page are still kept.
 */
export function mergeManagerResponses(
  responses: any[],
  options: MergeManagerResponsesOptions = {}
): any {
  const objects = responses.filter(
    (response): response is Record<string, any> =>
      Boolean(response) && typeof response === 'object' && !Array.isArray(response)
  );
  if (objects.length === 0) return null;
  if (objects.length === 1) return objects[0];
  const targetLegs = typeof options.targetLegs === 'number' && Number.isFinite(options.targetLegs) && options.targetLegs > 0
    ? Math.floor(options.targetLegs)
    : null;
  const pageDecisions = objects.map((obj, index) => ({
    index,
    obj,
    picks: dedupeManagerPicks(obj.picks),
  }));
  const nonEmpty = pageDecisions.filter(page => page.picks.length > 0);
  let chosenIndex = -1;
  if (targetLegs !== null) {
    const exact = nonEmpty.filter(page => page.picks.length === targetLegs);
    if (exact.length > 0) chosenIndex = exact[exact.length - 1]!.index;
  }
  if (chosenIndex < 0 && nonEmpty.length > 0) {
    chosenIndex = nonEmpty[nonEmpty.length - 1]!.index;
  }
  if (chosenIndex < 0) chosenIndex = objects.length - 1;
  const chosen = objects[chosenIndex]!;
  const chosenPicks = dedupeManagerPicks(chosen.picks);
  const merged: Record<string, any> = { ...chosen };
  if (Array.isArray(chosen.picks) || objects.some(obj => Array.isArray(obj.picks))) {
    merged.picks = chosenPicks;
  }
  const summaries: string[] = [];
  const seenSummary = new Set<string>();
  for (const obj of objects) {
    const text = typeof obj.summary === 'string' ? obj.summary.trim() : '';
    if (!text) continue;
    const key = text.toLowerCase().slice(0, 160);
    if (seenSummary.has(key)) continue;
    seenSummary.add(key);
    summaries.push(text);
  }
  if (summaries.length > 0) merged.summary = summaries.join(' | ').slice(0, 4000);
  const analyses: string[] = [];
  const seenAnalysis = new Set<string>();
  for (const obj of objects) {
    const text = typeof obj.analysis === 'string' ? obj.analysis.trim() : '';
    if (!text) continue;
    const key = text.toLowerCase().slice(0, 160);
    if (seenAnalysis.has(key)) continue;
    seenAnalysis.add(key);
    analyses.push(text);
  }
  if (analyses.length > 0) merged.analysis = analyses.join('\n\n').slice(0, 6000);
  const components: any[] = [];
  const seenComponents = new Set<string>();
  for (const obj of objects) {
    if (!Array.isArray(obj.components)) continue;
    for (const component of obj.components) {
      const key = JSON.stringify(component);
      if (seenComponents.has(key)) continue;
      seenComponents.add(key);
      components.push(component);
    }
  }
  if (components.length > 0) merged.components = components;
  if (chosenPicks.length > 0) {
    merged.wageringPass = false;
    merged.pass = false;
  } else if (objects.some(obj => obj.wageringPass === true)) {
    merged.wageringPass = true;
  }
  return merged;
}

/** True when a prompt contains every event header and every R# row from the full board. */
export function promptContainsFullBoard(
  prompt: string,
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[]
): boolean {
  if (!prompt) return false;
  const allHeaders = (headers || []).slice(0, MAX_SLATE_EVENTS);
  const fullEntries = buildFullBoardEntries(allHeaders, entries);
  for (const header of allHeaders) {
    if (!prompt.includes(header.eventId)) return false;
  }
  const rows = new Set<string>();
  for (const header of allHeaders) {
    for (const option of header.options || []) {
      if (option.id) rows.add(option.id.toUpperCase());
    }
  }
  for (const entry of fullEntries) {
    for (const match of String(entry.rows || '').matchAll(/\bR\d+\b/gi)) {
      rows.add(match[0].toUpperCase());
    }
  }
  for (const row of rows) {
    if (!new RegExp(`\\b${row}\\b`).test(prompt)) return false;
  }
  return true;
}

export type { FullSlatePagePlan, FullSlatePlanResult };
