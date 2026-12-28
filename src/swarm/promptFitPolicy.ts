/**
 * Cut 4: the single portable owner of prompt limits, fit checks, trimming,
 * page planning, page prompt composition, and page merging.
 * No Node-only APIs, agent imports, pipeline imports, or provider adapters.
 */
import { TokenEstimator } from './compression/tokenEstimator.ts';
import { renderHeaders, type GameHeader } from './context/gameHeaders.ts';
import { MAX_SLATE_EVENTS } from './contract/wireContract.ts';
import { getModelCapabilities, type ModelCapabilities } from './providers/profiles/registry.ts';
import {
  compressDossierPillarSummary,
  formatCompactDossierRows,
  formatDossierGapLine,
  formatUnifiedPerGameDossier,
  getDossierEntryGaps,
  getVigFreeMarketProbabilitiesByRow,
  summarizeDossierCoverage,
  type DossierDataGap,
  type UnifiedGameDossierEntry
} from './engine/unifiedDossier.ts';
import type { AnalystScorecard, CriticScorecard } from './types.ts';
import { formatInjuryUnknown, normalizeInjurySummary } from './injuryState.ts';
import type { ScorecardSeatResult } from './engine/scorecard.ts';
import {
  COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION,
  COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
  COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION,
  CRITIC_VERDICT_SYSTEM_INSTRUCTION
} from './engine/constants.ts';
import { DEFAULT_PROVIDER_MODELS, isModelDead } from './server/modelsProvider.ts';
import { globalProviderLimiter, estimateTokens } from './providers/limiter.ts';
import {
  isFree1MContextModel,
  isManagerLongContextRoutingEnabled
} from './seatChainPolicy.ts';


// ============================================================================
// Budgets and prompt assembly (from promptBudget.ts)
// ============================================================================

export interface SeatBudget {
  maxPromptChars: number;
  maxToolResultChars: number;
  maxToolCalls: number;
}

export interface PromptParts {
  systemInstruction?: string;
  toolSchemas?: string;
  prompt?: string;
  toolResults?: string;
  reports?: string;
  [key: string]: string | undefined;
}

export function seatBudget(provider?: string, model?: string): SeatBudget {
  const caps = getModelCapabilities(provider, model);
  return {
    maxPromptChars: caps.maxPromptChars,
    maxToolResultChars: caps.maxToolResultChars,
    maxToolCalls: caps.maxToolCalls
  };
}

export function assemblePrompt(parts: PromptParts): string {
  const chunks: string[] = [];
  if (parts.systemInstruction?.trim()) chunks.push(parts.systemInstruction.trim());
  if (parts.toolSchemas?.trim()) chunks.push(parts.toolSchemas.trim());
  if (parts.prompt?.trim()) chunks.push(parts.prompt.trim());
  if (parts.toolResults?.trim()) chunks.push(parts.toolResults.trim());
  if (parts.reports?.trim()) chunks.push(parts.reports.trim());
  return chunks.join('\n\n');
}

/**
 * Asserts that the total prompt parts fit within model maxPromptChars.
 * Throws in test environments when exceeding budget.
 * In production, trims reports and toolResults (never instructions/schemas).
 */
export function assertPromptFits(
  provider: string | undefined,
  parts: PromptParts,
  options?: { isTest?: boolean; model?: string }
): string {
  const budget = seatBudget(provider, options?.model);
  const isTest =
    options?.isTest ??
    (typeof process !== 'undefined' &&
      (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'));

  const sysLen = (parts.systemInstruction || '').length;
  const toolSchemaLen = (parts.toolSchemas || '').length;
  const promptLen = (parts.prompt || '').length;
  let toolResults = parts.toolResults || '';
  let reports = parts.reports || '';

  const fixedLen = sysLen + toolSchemaLen + promptLen;
  const total = fixedLen + toolResults.length + reports.length;

  if (total <= budget.maxPromptChars) {
    return assemblePrompt({ ...parts, toolResults, reports });
  }

  if (isTest) {
    throw new Error(
      `Prompt exceeds ${provider || 'default'} budget: ${total} chars > ${budget.maxPromptChars} max (overflow: ${total - budget.maxPromptChars})`
    );
  }

  // Production trim path: trim reports first, then toolResults. Never trim instructions or prompt.
  let allowedDynamic = Math.max(0, budget.maxPromptChars - fixedLen - 30);
  if (reports.length > allowedDynamic) {
    reports = reports.slice(0, Math.max(0, allowedDynamic - 15)) + '\n…[truncated]';
  }
  allowedDynamic = Math.max(0, allowedDynamic - reports.length);

  if (toolResults.length > allowedDynamic) {
    toolResults = toolResults.slice(0, Math.max(0, allowedDynamic - 15)) + '\n…[truncated]';
  }

  return assemblePrompt({ ...parts, toolResults, reports });
}

// ============================================================================
// Trimmer (from promptTrimmer.ts)
// ============================================================================

export type MemoryClassName = 'clusterDigests' | 'historicalBaselines';

export const PROMPT_TRIM_MARKER = '\n\n[trimmed for manager context ceiling]';

/** Share of the available memory budget for each memory class. Normalised over present classes. */
export const MEMORY_CLASS_QUOTA_SHARES: Readonly<Record<MemoryClassName, number>> = {
    clusterDigests: 0.5,
    historicalBaselines: 0.5
};

export const MIN_CLUSTER_DIGESTS_KEPT = 1;
export const MIN_HISTORICAL_BASELINES_KEPT = 1;

/** Keep-one minimum for each memory class. */
export const MEMORY_CLASS_KEEP_MINIMUMS: Readonly<Record<MemoryClassName, number>> = {
    clusterDigests: MIN_CLUSTER_DIGESTS_KEPT,
    historicalBaselines: MIN_HISTORICAL_BASELINES_KEPT
};

/** Smallest item length a class quota will try to keep before dropping later items. */
export const MIN_MEMORY_ITEM_CHARS = 24;
/** Lines at least this long can be deduplicated. */
export const MIN_DEDUPE_LINE_CHARS = 24;
/** Longest single line kept in the Tool evidence section after the verbose-evidence cut. */
export const MAX_EVIDENCE_LINE_CHARS = 240;
/** Shortest evidence line that can be removed because another section already cites it. */
export const MIN_ALREADY_CITED_CHARS = 60;

export const STALE_LINE_PATTERN =
    /(?:\[\s*stale\s*\]|\bstale:\s*(?:line|consensus|odds)\b|\b(?:line|consensus|odds)\s+stale\b[\s\S]*?\b(?:do not use|ignore|older than)\b|\bolder than \d+h\b[\s\S]*?\bdo not use\b)/i;

export const MEMORY_CLASS_LABELS: Readonly<Record<MemoryClassName, string>> = {
    clusterDigests: 'Cluster Digests',
    historicalBaselines: 'Historical Baselines'
};

const MEMORY_CLASS_HEADER_RE: Readonly<Record<MemoryClassName, RegExp>> = {
    clusterDigests: /^Cluster Digests:\s*$/i,
    historicalBaselines: /^(?:Historical Baselines:|\[Historical Baselines & Past Lessons\]:)\s*$/i
};

const SECTION_BOUNDARY_LINE_RE =
    /^(?:Task:|Output & Slate Contract:|Game Slate:|Cluster Digests:|Historical Baselines:|\[Historical Baselines & Past Lessons\]:|Analyst Reports:|Raw Board:|Critic Result:|Tool evidence:|Specialist Coverage:|ALLOWED_PROPOSER_ROWS:|App-computed counts:|\[Cross-Analyst Consensus|\[SEAT_CONFLICT|\[Debate Digest|\[Previous Verification Critique|\[VETOED LEGS|\[AUTHORITATIVE LEG GROUNDING FACTS|\[Fresh Tool Evidence|\[Consensus|\[IMMUTABLE GAME CONTEXT|\[SUPABASE LIVE MARKET STEAM|\[Action Plan)/i;

export interface PromptSection {
    start: number;
    end: number;
    headerLine: string;
    headerEnd: number;
    raw: string;
    body: string;
    core: string;
    leadingNewline: boolean;
    trailingNewlines: string;
}

function computeLineStarts(lines: string[]): number[] {
    const starts: number[] = new Array(lines.length);
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
        starts[i] = offset;
        offset += (lines[i] ?? '').length + 1;
    }
    return starts;
}

function findSectionByMatcher(prompt: string, matcher: (trimmedLine: string) => boolean): PromptSection | undefined {
    const lines = prompt.split('\n');
    const starts = computeLineStarts(lines);
    let headerIdx = -1;
    for (let i = 0; i < lines.length; i++) {
        if (matcher((lines[i] ?? '').trim())) {
            headerIdx = i;
            break;
        }
    }
    if (headerIdx < 0) return undefined;
    let end = prompt.length;
    for (let j = headerIdx + 1; j < lines.length; j++) {
        const trimmed = (lines[j] ?? '').trim();
        if (trimmed && SECTION_BOUNDARY_LINE_RE.test(trimmed) && !matcher(trimmed)) {
            end = starts[j] ?? end;
            break;
        }
    }
    const start = starts[headerIdx] ?? 0;
    const headerLine = lines[headerIdx] ?? '';
    const headerEnd = start + headerLine.length;
    const raw = prompt.slice(start, end);
    const body = prompt.slice(headerEnd, end);
    const leadingNewline = body.startsWith('\n');
    const afterLeading = leadingNewline ? body.slice(1) : body;
    const trailingMatch = afterLeading.match(/\n*$/);
    const trailingNewlines = trailingMatch ? trailingMatch[0] : '';
    const core = trailingMatch
        ? afterLeading.slice(0, afterLeading.length - trailingNewlines.length)
        : afterLeading;
    return {
        start,
        end,
        headerLine,
        headerEnd,
        raw,
        body,
        core,
        leadingNewline,
        trailingNewlines
    };
}

export function findPromptSection(prompt: string, header: string): PromptSection | undefined {
    const wanted = header.trim().toLowerCase();
    return findSectionByMatcher(prompt, (line) => line.trim().toLowerCase() === wanted);
}

function findMemorySection(prompt: string, name: MemoryClassName): PromptSection | undefined {
    const headerRe = MEMORY_CLASS_HEADER_RE[name];
    return findSectionByMatcher(prompt, (line) => headerRe.test(line));
}

/** Replace a section with new text (without trailing newlines); the old trailing newlines stay. */
export function replacePromptSectionText(prompt: string, header: string, newSectionText: string): string {
    const section = findPromptSection(prompt, header);
    if (!section) {
        if (!newSectionText) return prompt;
        const sep = prompt.endsWith('\n\n') ? '' : '\n\n';
        return `${prompt}${sep}${newSectionText}`;
    }
    if (!newSectionText) {
        return `${prompt.slice(0, section.start)}${prompt.slice(section.end)}`;
    }
    const normalized = newSectionText.replace(/\n+$/, '');
    return `${prompt.slice(0, section.start)}${normalized}${section.trailingNewlines}${prompt.slice(section.end)}`;
}

function buildSectionRaw(section: PromptSection, newCore: string): string {
    const lead = section.leadingNewline ? '\n' : '';
    return `${section.headerLine}${lead}${newCore}${section.trailingNewlines}`;
}

interface MemoryClassState {
    name: MemoryClassName;
    section: PromptSection;
    lead: string;
    items: string[];
    overhead: number;
    minTarget: number;
}

function splitMemoryItems(name: MemoryClassName, core: string): { lead: string; items: string[] } {
    const trimmed = core.trim();
    if (!trimmed) return { lead: '', items: [] };

    if (name === 'clusterDigests') {
        const markerMatches = [...trimmed.matchAll(/\[Cluster:/gi)];
        if (markerMatches.length >= 1) {
            const firstIdx = markerMatches[0]?.index ?? 0;
            const lead = trimmed.slice(0, firstIdx).trim();
            const rest = trimmed.slice(firstIdx);
            const items = rest
                .split(/(?=\[Cluster:)/i)
                .map((part) => part.trim())
                .filter(Boolean);
            return { lead, items };
        }
        return {
            lead: '',
            items: trimmed
                .split(/\n{2,}/)
                .map((part) => part.trim())
                .filter(Boolean)
        };
    }

    const baselineMatches = [...trimmed.matchAll(/\[Baseline\s+\d+\]:/gi)];
    if (baselineMatches.length >= 1) {
        const firstIdx = baselineMatches[0]?.index ?? 0;
        const lead = trimmed.slice(0, firstIdx).trim();
        const rest = trimmed.slice(firstIdx);
        const items = rest
            .split(/(?=\[Baseline\s+\d+\]:)/i)
            .map((part) => part.trim())
            .filter(Boolean);
        return { lead, items };
    }
    return {
        lead: '',
        items: trimmed
            .split(/\n{2,}/)
            .map((part) => part.trim())
            .filter(Boolean)
    };
}

function parseMemoryClassState(prompt: string, name: MemoryClassName): MemoryClassState | undefined {
    const section = findMemorySection(prompt, name);
    if (!section) return undefined;
    const { lead, items } = splitMemoryItems(name, section.core);
    if (items.length === 0) return undefined;
    const overhead =
        section.headerLine.length +
        (section.leadingNewline ? 1 : 0) +
        section.trailingNewlines.length +
        (lead ? lead.length + 2 : 0);
    const minTarget = Math.min(section.raw.length, overhead + MIN_MEMORY_ITEM_CHARS);
    return { name, section, lead, items, overhead, minTarget };
}

function fitItemsToBudget(items: string[], budgetForItems: number, minKeep: number) {
    if (items.length === 0) return { items: [] as string[], keptCount: 0 };
    const keepMinimum = Math.min(items.length, Math.max(1, Math.floor(minKeep)));
    if (budgetForItems <= 0) return { items: [] as string[], keptCount: 0 };

    let keepCount = items.length;
    while (keepCount > keepMinimum) {
        const separatorTotal = 2 * (keepCount - 1);
        const minNeeded = keepCount * MIN_MEMORY_ITEM_CHARS + separatorTotal;
        if (budgetForItems >= minNeeded && budgetForItems >= keepCount) break;
        keepCount--;
    }

    const kept = items.slice(0, keepCount);
    const separatorTotal = 2 * (kept.length - 1);
    const bodyBudget = Math.max(0, budgetForItems - separatorTotal);
    if (bodyBudget < kept.length) {
        // Not enough room for one character in every kept item; keep the first minimum item only.
        const first = kept[0] ?? '';
        const tiny = bodyBudget > 0 ? first.slice(0, Math.min(first.length, bodyBudget)) : '';
        return { items: tiny ? [tiny] : [], keptCount: tiny ? 1 : 0 };
    }

    const allocations: number[] = new Array(kept.length).fill(0);
    let remaining = bodyBudget;
    let open = kept.map((_, index) => index);
    while (remaining > 0 && open.length > 0) {
        const share = Math.floor(remaining / open.length);
        if (share <= 0) {
            for (let j = 0; j < open.length && remaining > 0; j++) {
                const idx = open[j];
                if (idx === undefined) continue;
                allocations[idx] = (allocations[idx] ?? 0) + 1;
                remaining--;
            }
            break;
        }
        const nextOpen: number[] = [];
        for (const idx of open) {
            const item = kept[idx] ?? '';
            const used = allocations[idx] ?? 0;
            const need = item.length - used;
            if (need <= share) {
                allocations[idx] = used + need;
                remaining -= need;
            } else {
                allocations[idx] = used + share;
                remaining -= share;
                nextOpen.push(idx);
            }
        }
        open = nextOpen;
    }

    const trimmedItems = kept
        .map((item, index) => {
            const alloc = allocations[index] ?? 0;
            if (alloc >= item.length) return item;
            if (alloc <= 0) return '';
            if (alloc === 1) return item.slice(0, 1);
            const cut = item.slice(0, alloc - 1).trimEnd();
            return cut ? `${cut}…` : item.slice(0, 1);
        })
        .filter(Boolean);
    return { items: trimmedItems, keptCount: trimmedItems.length };
}

interface ShrunkClass {
    raw: string;
    keptCount: number;
    dropped: boolean;
    reason?: string;
}

function shrinkMemoryClassToTarget(state: MemoryClassState, targetChars: number): ShrunkClass {
    if (targetChars >= state.section.raw.length) {
        return { raw: state.section.raw, keptCount: state.items.length, dropped: false };
    }
    const availableForItems = targetChars - state.overhead;
    if (availableForItems <= 0) {
        return {
            raw: '',
            keptCount: 0,
            dropped: true,
            reason: 'quota_below_minimum_item'
        };
    }
    const keepMinimum = MEMORY_CLASS_KEEP_MINIMUMS[state.name];
    const fitted = fitItemsToBudget(state.items, availableForItems, keepMinimum);
    if (fitted.items.length === 0) {
        return {
            raw: '',
            keptCount: 0,
            dropped: true,
            reason: 'quota_below_minimum_item'
        };
    }
    const newCore = [state.lead, fitted.items.join('\n\n')].filter(Boolean).join('\n\n');
    return {
        raw: buildSectionRaw(state.section, newCore),
        keptCount: fitted.keptCount,
        dropped: false
    };
}

function allocateMemoryClassTargets(
    states: MemoryClassState[],
    targetMemoryChars: number
): Record<MemoryClassName, number> {
    const allocation: Record<MemoryClassName, number> = {
        clusterDigests: 0,
        historicalBaselines: 0
    };
    if (states.length === 0) return allocation;
    const rawLengths: Record<MemoryClassName, number> = {
        clusterDigests: 0,
        historicalBaselines: 0
    };
    const floors: Record<MemoryClassName, number> = {
        clusterDigests: 0,
        historicalBaselines: 0
    };
    for (const state of states) {
        rawLengths[state.name] = state.section.raw.length;
        floors[state.name] = Math.min(state.section.raw.length, state.minTarget);
    }
    const totalShare = states.reduce(
        (sum, s) => sum + Math.max(0, MEMORY_CLASS_QUOTA_SHARES[s.name] || 0),
        0
    );
    const shareFor = (name: MemoryClassName): number =>
        totalShare > 0 ? Math.max(0, MEMORY_CLASS_QUOTA_SHARES[name] || 0) / totalShare : 1 / states.length;

    for (const state of states) {
        const desired = Math.floor(targetMemoryChars * shareFor(state.name));
        allocation[state.name] = Math.min(rawLengths[state.name], Math.max(floors[state.name], desired));
    }

    let total = states.reduce((sum, s) => sum + allocation[s.name], 0);
    if (total < targetMemoryChars) {
        let remaining = targetMemoryChars - total;
        while (remaining > 0) {
            const active = states.filter((s) => allocation[s.name] < rawLengths[s.name]);
            if (active.length === 0) break;
            const activeShareTotal = active.reduce(
                (sum, s) => sum + Math.max(0, MEMORY_CLASS_QUOTA_SHARES[s.name] || 0),
                0
            );
            let allocated = 0;
            for (const state of active) {
                if (remaining <= 0) break;
                const weight = activeShareTotal > 0
                    ? Math.max(0, MEMORY_CLASS_QUOTA_SHARES[state.name] || 0) / activeShareTotal
                    : 1 / active.length;
                const cap = rawLengths[state.name] - allocation[state.name];
                const want = Math.min(cap, Math.floor(remaining * weight));
                if (want > 0) {
                    allocation[state.name] += want;
                    remaining -= want;
                    allocated += want;
                }
            }
            if (allocated === 0) {
                for (const state of active) {
                    if (remaining <= 0) break;
                    if (allocation[state.name] < rawLengths[state.name]) {
                        allocation[state.name] += 1;
                        remaining -= 1;
                    }
                }
            }
        }
    } else if (total > targetMemoryChars) {
        let excess = total - targetMemoryChars;
        while (excess > 0) {
            const active = states.filter((s) => allocation[s.name] > floors[s.name]);
            if (active.length === 0) break;
            let reduced = 0;
            for (const state of active) {
                if (excess <= 0) break;
                const reducible = allocation[state.name] - floors[state.name];
                const cut = Math.min(reducible, Math.ceil(excess / active.length));
                if (cut > 0) {
                    allocation[state.name] -= cut;
                    excess -= cut;
                    reduced += cut;
                }
            }
            if (reduced === 0) break;
        }
    }
    return allocation;
}

interface MemoryTrimOutcome {
    prompt: string;
    freedChars: number;
    steps: TrimStep[];
    dropped: MemoryClassDrop[];
    keptCounts: Record<MemoryClassName, number>;
    hadItems: Record<MemoryClassName, boolean>;
}

export interface MemoryClassDrop {
    className: MemoryClassName;
    reason: string;
    freedChars: number;
}

function countMemoryItems(prompt: string, name: MemoryClassName): number {
    const section = findMemorySection(prompt, name);
    if (!section) return 0;
    return splitMemoryItems(name, section.core).items.length;
}

function trimMemoryClassesByQuota(prompt: string, maxChars: number): MemoryTrimOutcome {
    const states = (['clusterDigests', 'historicalBaselines'] as MemoryClassName[])
        .map((name) => parseMemoryClassState(prompt, name))
        .filter((state): state is MemoryClassState => Boolean(state));
    const keptCounts: Record<MemoryClassName, number> = {
        clusterDigests: countMemoryItems(prompt, 'clusterDigests'),
        historicalBaselines: countMemoryItems(prompt, 'historicalBaselines')
    };
    const hadItems: Record<MemoryClassName, boolean> = {
        clusterDigests: keptCounts.clusterDigests > 0,
        historicalBaselines: keptCounts.historicalBaselines > 0
    };
    const steps: TrimStep[] = [];
    const dropped: MemoryClassDrop[] = [];
    if (states.length === 0 || prompt.length <= maxChars) {
        return { prompt, freedChars: 0, steps, dropped, keptCounts, hadItems };
    }

    const totalMemoryChars = states.reduce((sum, state) => sum + state.section.raw.length, 0);
    const minTotal = states.reduce(
        (sum, state) => sum + Math.min(state.section.raw.length, state.minTarget),
        0
    );
    const overflow = prompt.length - maxChars;
    const targetMemoryTotal = Math.max(minTotal, totalMemoryChars - overflow);
    const targets = allocateMemoryClassTargets(states, targetMemoryTotal);

    const replacements: Array<{ start: number; end: number; text: string }> = [];
    for (const state of states) {
        const target = targets[state.name];
        const shrunk = shrinkMemoryClassToTarget(state, target);
        const oldLength = state.section.raw.length;
        const newLength = shrunk.raw.length;
        const freed = Math.max(0, oldLength - newLength);
        if (freed > 0) {
            steps.push({ name: `memory_${state.name}`, freedChars: freed });
        }
        keptCounts[state.name] = shrunk.keptCount;
        if (shrunk.dropped) {
            dropped.push({
                className: state.name,
                reason: shrunk.reason || 'quota_below_minimum_item',
                freedChars: oldLength
            });
        }
        replacements.push({ start: state.section.start, end: state.section.end, text: shrunk.raw });
    }
    replacements.sort((a, b) => b.start - a.start);
    let result = prompt;
    for (const replacement of replacements) {
        result = `${result.slice(0, replacement.start)}${replacement.text}${result.slice(replacement.end)}`;
    }
    return {
        prompt: result,
        freedChars: prompt.length - result.length,
        steps,
        dropped,
        keptCounts,
        hadItems
    };
}

export interface TrimStep {
    name: string;
    freedChars: number;
}

export interface PromptTrimResult {
    prompt: string;
    trimmed: boolean;
    freedChars: number;
    steps: TrimStep[];
    droppedMemoryClasses: MemoryClassDrop[];
    memoryKept: Record<MemoryClassName, number>;
    promptChars: number;
    limitChars: number;
}

export interface PromptTrimOptions {
    scope?: string;
    marker?: string;
    stopBeforeResidual?: boolean;
    residualTrim?: (prompt: string, maxChars: number) => string;
    tailDropLabel?: string;
    onDropSection?: (sectionName: string) => void;
    logger?: (line: string) => void;
}

function memorySectionRanges(prompt: string): Array<{ start: number; end: number }> {
    const ranges: Array<{ start: number; end: number }> = [];
    for (const name of ['clusterDigests', 'historicalBaselines'] as MemoryClassName[]) {
        const section = findMemorySection(prompt, name);
        if (section) ranges.push({ start: section.start, end: section.end });
    }
    return ranges;
}

function isOffsetInRanges(offset: number, ranges: Array<{ start: number; end: number }>): boolean {
    return ranges.some((range) => offset >= range.start && offset <= range.end);
}

function transformNonMemoryLines(
    prompt: string,
    transform: (line: string, index: number, offset: number) => string | null
): string {
    const lines = prompt.split('\n');
    const starts = computeLineStarts(lines);
    const ranges = memorySectionRanges(prompt);
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const offset = starts[i] ?? 0;
        if (isOffsetInRanges(offset, ranges)) {
            out.push(line);
            continue;
        }
        const next = transform(line, i, offset);
        if (next !== null) out.push(next);
    }
    return out.join('\n');
}

function normalizeCompareLine(line: string): string {
    return line.trim().replace(/\s+/g, ' ').toLowerCase();
}

function dedupeDuplicateLines(prompt: string): string {
    const seen = new Set<string>();
    return transformNonMemoryLines(prompt, (line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.length < MIN_DEDUPE_LINE_CHARS) return line;
        if (SECTION_BOUNDARY_LINE_RE.test(trimmed)) return line;
        const key = normalizeCompareLine(line);
        if (seen.has(key)) return null;
        seen.add(key);
        return line;
    });
}

function removeStaleLines(prompt: string): string {
    return transformNonMemoryLines(prompt, (line) => {
        const trimmed = line.trim();
        if (trimmed && STALE_LINE_PATTERN.test(trimmed)) return null;
        return line;
    });
}

function isStructuredEventEvidence(core: string): boolean {
    return /^\s*EVENT\s+/m.test(core);
}

function compressVerboseEvidence(prompt: string): string {
    const section = findPromptSection(prompt, 'Tool evidence:');
    if (!section || !section.core) return prompt;
    // Whole EVENT blocks are trimmed by the caller's evidence-block rules; do not split them here.
    if (isStructuredEventEvidence(section.core)) return prompt;
    const lines = section.core.split('\n');
    let changed = false;
    const compressed = lines.map((line) => {
        if (line.length <= MAX_EVIDENCE_LINE_CHARS) return line;
        changed = true;
        const cut = line.slice(0, MAX_EVIDENCE_LINE_CHARS - 1).trimEnd();
        return `${cut}…`;
    });
    if (!changed) return prompt;
    const newSection = `${section.headerLine}\n${compressed.join('\n')}`;
    return replacePromptSectionText(prompt, 'Tool evidence:', newSection);
}

function removeAlreadyCitedPassages(prompt: string): string {
    const evidenceSection = findPromptSection(prompt, 'Tool evidence:');
    if (!evidenceSection || !evidenceSection.core) return prompt;
    if (isStructuredEventEvidence(evidenceSection.core)) return prompt;

    const citedLines: string[] = [];
    for (const header of ['Analyst Reports:', 'Cluster Digests:', 'Critic Result:']) {
        const section = findPromptSection(prompt, header);
        if (!section || !section.core) continue;
        for (const line of section.core.split('\n')) {
            const normalized = normalizeCompareLine(line);
            if (normalized.length >= MIN_ALREADY_CITED_CHARS) citedLines.push(normalized);
        }
    }
    if (citedLines.length === 0) return prompt;

    let changed = false;
    const keptLines: string[] = [];
    for (const line of evidenceSection.core.split('\n')) {
        const normalized = normalizeCompareLine(line);
        if (
            normalized.length >= MIN_ALREADY_CITED_CHARS &&
            citedLines.some((cited) => normalized === cited || normalized.includes(cited))
        ) {
            changed = true;
            continue;
        }
        keptLines.push(line);
    }
    if (!changed) return prompt;
    const newSection = `${evidenceSection.headerLine}\n${keptLines.join('\n')}`;
    return replacePromptSectionText(prompt, 'Tool evidence:', newSection);
}

function defaultResidualTrim(prompt: string, maxChars: number, marker: string): string {
    if (prompt.length <= maxChars) return prompt;
    if (maxChars <= marker.length) return prompt.slice(0, Math.max(0, maxChars));
    const trimTarget = Math.max(0, maxChars - marker.length);
    const lastBreak = Math.max(prompt.lastIndexOf('\n\n', trimTarget), prompt.lastIndexOf('\n', trimTarget));
    const cut = lastBreak > trimTarget * 0.5 && lastBreak > 0 ? lastBreak : trimTarget;
    const body = prompt.slice(0, cut).trimEnd();
    return `${body}${marker}`;
}

function logLine(logger: ((line: string) => void) | undefined, line: string): void {
    if (logger) {
        logger(line);
        return;
    }
    console.info(line);
}

export function trimPromptToLimit(
    prompt: string,
    maxChars: number,
    options: PromptTrimOptions = {}
): PromptTrimResult {
    const scope = options.scope || 'manager';
    const marker = options.marker ?? PROMPT_TRIM_MARKER;
    const steps: TrimStep[] = [];
    const droppedMemoryClasses: MemoryClassDrop[] = [];
    const initialMemoryCounts: Record<MemoryClassName, number> = {
        clusterDigests: countMemoryItems(prompt, 'clusterDigests'),
        historicalBaselines: countMemoryItems(prompt, 'historicalBaselines')
    };
    const keptCounts: Record<MemoryClassName, number> = { ...initialMemoryCounts };

    if (prompt.length <= maxChars) {
        return {
            prompt,
            trimmed: false,
            freedChars: 0,
            steps,
            droppedMemoryClasses,
            memoryKept: keptCounts,
            promptChars: prompt.length,
            limitChars: maxChars
        };
    }

    let result = prompt;

    // 1. Low-value cuts before memory is touched.
    const lowValuePasses: Array<{ name: string; apply: (text: string) => string }> = [
        { name: 'duplicate_lines', apply: dedupeDuplicateLines },
        { name: 'stale_lines', apply: removeStaleLines },
        { name: 'verbose_evidence', apply: compressVerboseEvidence },
        { name: 'already_cited', apply: removeAlreadyCitedPassages }
    ];
    for (const pass of lowValuePasses) {
        if (result.length <= maxChars) break;
        const before = result.length;
        result = pass.apply(result);
        const freed = before - result.length;
        if (freed > 0) steps.push({ name: pass.name, freedChars: freed });
    }

    // 2. Memory classes: shrink each by per-class quota, never below the keep-one minimum.
    if (result.length > maxChars) {
        const memoryOutcome = trimMemoryClassesByQuota(result, maxChars);
        if (memoryOutcome.freedChars > 0) {
            steps.push(...memoryOutcome.steps);
            result = memoryOutcome.prompt;
        }
        for (const name of ['clusterDigests', 'historicalBaselines'] as MemoryClassName[]) {
            keptCounts[name] = memoryOutcome.keptCounts[name];
        }
        for (const drop of memoryOutcome.dropped) {
            droppedMemoryClasses.push(drop);
            options.onDropSection?.(MEMORY_CLASS_LABELS[drop.className]);
        }
    }

    // 3. Residual cut from the caller, or the default tail cut.
    if (result.length > maxChars && !options.stopBeforeResidual) {
        const countsBeforeResidual: Record<MemoryClassName, number> = {
            clusterDigests: countMemoryItems(result, 'clusterDigests'),
            historicalBaselines: countMemoryItems(result, 'historicalBaselines')
        };
        const before = result.length;
        const residual = options.residualTrim
            ? options.residualTrim(result, maxChars)
            : defaultResidualTrim(result, maxChars, marker);
        result = residual.length > maxChars ? defaultResidualTrim(residual, maxChars, marker) : residual;
        const freed = before - result.length;
        if (freed > 0) {
            steps.push({ name: options.residualTrim ? 'residual_cut' : 'tail_cut', freedChars: freed });
            if (!options.residualTrim) options.onDropSection?.(options.tailDropLabel || 'manager prompt tail');
        }
        for (const name of ['clusterDigests', 'historicalBaselines'] as MemoryClassName[]) {
            const afterCount = countMemoryItems(result, name);
            keptCounts[name] = afterCount;
            if (countsBeforeResidual[name] > 0 && afterCount === 0) {
                const alreadyDropped = droppedMemoryClasses.some((drop) => drop.className === name);
                if (!alreadyDropped) {
                    droppedMemoryClasses.push({
                        className: name,
                        reason: 'residual_trim_after_memory_floor',
                        freedChars: 0
                    });
                    options.onDropSection?.(MEMORY_CLASS_LABELS[name]);
                }
            }
        }
    }

    const totalFreed = prompt.length - result.length;
    if (totalFreed > 0 || steps.some((step) => step.freedChars > 0)) {
        const stepSummary = steps.map((step) => `${step.name}=${step.freedChars}`).join(',');
        logLine(
            options.logger,
            `[PromptTrimmer] scope=${scope} steps=${stepSummary || 'none'} freedChars=${totalFreed} promptChars=${result.length} limitChars=${maxChars}`
        );
    }
    for (const drop of droppedMemoryClasses) {
        logLine(
            options.logger,
            `[PromptTrimmer] memory_class_dropped class=${drop.className} reason=${drop.reason} freedChars=${drop.freedChars}`
        );
    }

    return {
        prompt: result,
        trimmed: result !== prompt,
        freedChars: totalFreed,
        steps,
        droppedMemoryClasses,
        memoryKept: keptCounts,
        promptChars: result.length,
        limitChars: maxChars
    };
}

// ============================================================================
// Seat fit (from seatFit.ts)
// ============================================================================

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
  /** Reject pages that would shrink compact dossier fields; forces smaller pages instead of dropping data. */
  preserveFullFields?: boolean;
  /** Total estimated input tokens across all pages (TPM budget), checked after packing. */
  maxTotalInputTokens?: number;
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
  /** Fit against the smallest provider limit across this seat chain. */
  providers?: SeatChainProviderRef[];
  /** Explicit pre-resolved bounds; takes precedence over provider limits. */
  bounds?: SeatFitBounds;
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

export interface SeatChainProviderRef {
  provider: string;
  model?: string;
  modelName?: string;
}

/** Smallest char and token limits across every provider a seat page may try. */
export function resolveSeatChainFitBounds(
  providers: SeatChainProviderRef[],
  kind: SeatFitKind,
): SeatFitBounds | undefined {
  const list = (providers || [])
    .filter((item) => item && String(item.provider || '').trim())
    .map((item) => getSeatFitBounds(item.provider, item.model ?? item.modelName, kind));
  if (list.length === 0) return undefined;
  const maxPromptChars = Math.min(...list.map((item) => item.maxPromptChars));
  const tokenCaps = list
    .map((item) => item.maxInputTokens)
    .filter((value): value is number => typeof value === 'number' && value > 0);
  return {
    maxPromptChars,
    ...(tokenCaps.length > 0 ? { maxInputTokens: Math.min(...tokenCaps) } : {}),
  };
}

export interface PromptFitCheckInput {
  systemInstruction: string;
  prompt: string;
  bounds: SeatFitBounds;
  /** Extra chars reserved by the caller's prompt envelope (scorecard manager keeps 2). */
  reservedChars?: number;
}

/** Single prompt-fit predicate: char sum (plus caller reserve) and payload token cap. */
export function promptFitsBounds(input: PromptFitCheckInput): boolean {
  const reservedChars = input.reservedChars ?? 0;
  const chars = input.systemInstruction.length + input.prompt.length + reservedChars;
  if (chars > input.bounds.maxPromptChars) return false;
  if (typeof input.bounds.maxInputTokens === 'number' && input.bounds.maxInputTokens > 0) {
    const payload = input.systemInstruction ? `${input.systemInstruction}\n${input.prompt}` : input.prompt;
    if (TokenEstimator.estimatePayloadTokens(payload) > input.bounds.maxInputTokens) return false;
  }
  return true;
}

export function seatContentFits(
  systemInstruction: string,
  prompt: string,
  bounds: SeatFitBounds,
): boolean {
  return promptFitsBounds({ systemInstruction, prompt, bounds });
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
  const bounds = input.bounds
    || (input.providers && input.providers.length > 0
      ? resolveSeatChainFitBounds(input.providers, input.kind)
      : undefined)
    || getSeatFitBounds(input.provider, input.model, input.kind);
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
      // When pages fit chars but exceed the token cap, retry planning with a tighter
      // char budget so the dossier formatter compacts the dossier instead of failing.
      const budgetScales = input.kind === 'analyst' ? [1, 0.85, 0.7, 0.55, 0.4, 0.3] : [1];
      for (const scale of budgetScales) {
        const scaledPromptChars = Math.max(1, Math.floor(bounds.maxPromptChars * scale));
        const planned = planFullSlatePages({
          headers: pagingHeaders,
          entries: paging.entries,
          systemInstruction: pagedSystem,
          maxPromptChars: scaledPromptChars,
          ...(typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0
            ? { maxInputTokens: bounds.maxInputTokens }
            : {}),
          ...(typeof paging.maxTotalInputTokens === 'number' && paging.maxTotalInputTokens > 0
            ? { maxTotalInputTokens: paging.maxTotalInputTokens }
            : {}),
          ...(paging.preserveFullFields ? { preserveFullFields: true } : {}),
          maxPages: paging.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS,
          maxGamesPerPage: paging.maxGamesPerPage ?? 7,
          headerOptionsLimit: paging.headerOptionsLimit ?? 0,
          toolSchemaChars: paging.toolSchemaChars ?? 2,
          ...(paging.dossierCharReserve !== undefined ? { dossierCharReserve: paging.dossierCharReserve } : {}),
          reservedSuffix,
          composePrompt: paging.composePrompt,
        });
        if (!planned || planned.pages.length === 0) continue;
        const expectedIds = pagingHeaders.map(header => header.eventId);
        const plannedIds = planned.pages.flatMap(page => page.eventIds);
        const coversAll =
          plannedIds.length === expectedIds.length &&
          plannedIds.every((id, index) => id === expectedIds[index]);
        if (!coversAll) continue;
        const pages: SeatFitPage[] = planned.pages.map(page => ({
          index: page.index,
          total: page.total,
          eventIds: page.eventIds,
          systemInstruction: pagedSystem,
          prompt: `${page.prompt}${suffix}`,
        }));
        if (!pages.every(page => seatContentFits(page.systemInstruction, page.prompt, bounds))) continue;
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
      // A required block that cannot fit after paging is trimmed (lessons first, then
      // low-priority blocks) instead of failing the seat; dropped blocks are recorded.
      const promptWithoutLessons = requestPrompt.split(requiredBlock.text).join('').trim();
      const dropped: string[] = ['lessons'];
      if (seatContentFits(requestSystemInstruction, promptWithoutLessons, bounds)) {
        return {
          ...base,
          fits: true,
          fit: {
            strategy: 'trimmed',
            droppedBlocks: dropped,
            pages: 1,
            originalChars,
            sentChars: requestSystemInstruction.length + promptWithoutLessons.length,
          },
          systemInstruction: requestSystemInstruction,
          prompt: promptWithoutLessons,
          pages: singlePage(requestSystemInstruction, promptWithoutLessons, pagingHeaders.map(h => h.eventId)),
        };
      }
      if (input.kind === 'analyst' && pagingHeaders.length > 0) {
        // Lessons were dropped, but the slate still exceeds the cap: page the slate
        // without the required block instead of tail-trimming games or rows away.
        const composeWithoutRequired = (page: {
          headersText: string;
          dossierText: string;
          eventIds: string[];
          index: number;
          total: number;
        }) => paging.composePrompt(page, {
          requiredBlockText: '',
          requiredBlockPage: { index: 0, total: 1 },
          blockOnly: false,
        });
        for (const scale of [1, 0.85, 0.7, 0.55, 0.4, 0.3]) {
          const planned = planFullSlatePages({
            headers: pagingHeaders,
            entries: paging.entries,
            systemInstruction: pagedSystem,
            maxPromptChars: Math.max(1, Math.floor(bounds.maxPromptChars * scale)),
            ...(typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0
              ? { maxInputTokens: bounds.maxInputTokens }
              : {}),
            ...(typeof paging.maxTotalInputTokens === 'number' && paging.maxTotalInputTokens > 0
              ? { maxTotalInputTokens: paging.maxTotalInputTokens }
              : {}),
            ...(paging.preserveFullFields ? { preserveFullFields: true } : {}),
            maxPages: paging.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS,
            maxGamesPerPage: paging.maxGamesPerPage ?? 7,
            headerOptionsLimit: paging.headerOptionsLimit ?? 0,
            toolSchemaChars: paging.toolSchemaChars ?? 2,
            ...(paging.dossierCharReserve !== undefined ? { dossierCharReserve: paging.dossierCharReserve } : {}),
            reservedSuffix,
            composePrompt: composeWithoutRequired,
          });
          if (!planned || planned.pages.length === 0) continue;
          const expectedIds = pagingHeaders.map(header => header.eventId);
          const plannedIds = planned.pages.flatMap(page => page.eventIds);
          if (plannedIds.length !== expectedIds.length || plannedIds.some((id, i) => id !== expectedIds[i])) continue;
          const pages: SeatFitPage[] = planned.pages.map(page => ({
            index: page.index,
            total: page.total,
            eventIds: page.eventIds,
            systemInstruction: pagedSystem,
            prompt: `${page.prompt}${suffix}`,
          }));
          if (!pages.every(page => seatContentFits(page.systemInstruction, page.prompt, bounds))) continue;
          const sentChars = pages.reduce(
            (sum, page) => sum + page.systemInstruction.length + page.prompt.length,
            0,
          );
          return {
            ...base,
            fits: true,
            fit: {
              strategy: 'trimmed',
              droppedBlocks: dropped,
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
      const fallback = fitByTrim({
        systemInstruction: requestSystemInstruction,
        prompt: promptWithoutLessons,
        bounds,
        trimSteps: [
          ...(input.trimSteps || []),
          {
            name: 'low_priority_blocks',
            apply: (prompt) => trimPromptToLimit(prompt, Math.max(0, bounds.maxPromptChars - requestSystemInstruction.length), {
              scope: 'seat',
              marker: '\n[context trimmed]',
            }).prompt,
          },
        ],
      });
      if (fallback.fits) {
        for (const name of fallback.droppedBlocks) {
          if (!dropped.includes(name)) dropped.push(name);
        }
        return {
          ...base,
          fits: true,
          fit: {
            strategy: 'trimmed',
            droppedBlocks: dropped,
            pages: 1,
            originalChars,
            sentChars: requestSystemInstruction.length + fallback.prompt.length,
          },
          systemInstruction: requestSystemInstruction,
          prompt: fallback.prompt,
          pages: singlePage(requestSystemInstruction, fallback.prompt, pagingHeaders.map(h => h.eventId)),
        };
      }
      const reason = requiredFit.reason ||
        `block "${requiredBlock.name}" size=${requiredBlock.text.length} chars cannot fit provider limit ${bounds.maxPromptChars} chars after paging`;
      return {
        ...base,
        fits: false,
        fit: {
          strategy: 'unfit',
          droppedBlocks: dropped,
          pages: 1,
          originalChars,
          sentChars: 0,
        },
        systemInstruction: pagedSystem,
        prompt: fallback.prompt,
        pages: singlePage(pagedSystem, fallback.prompt, pagingHeaders.map(h => h.eventId)),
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

  // Never hand an over-cap single page to the provider failover chain. If paging and
  // explicit trimmers could not fit it, apply the existing seat trim rule and record it.
  let finalPrompt = trimmed.prompt;
  const finalDropped = [...trimmed.droppedBlocks];
  if (input.kind === 'analyst' && input.paging && !seatContentFits(requestSystemInstruction, finalPrompt, bounds)) {
    const promptRoom = Math.max(0, bounds.maxPromptChars - requestSystemInstruction.length);
    const charTrimmed = trimPromptToLimit(finalPrompt, promptRoom, {
      scope: 'seat',
      marker: '\n[context trimmed]',
    }).prompt;
    let tokenTrimmed = charTrimmed;
    if (typeof bounds.maxInputTokens === 'number' && bounds.maxInputTokens > 0) {
      const sysTokens = TokenEstimator.estimatePayloadTokens(requestSystemInstruction);
      const remaining = Math.max(1, bounds.maxInputTokens - sysTokens - 1);
      if (TokenEstimator.estimatePayloadTokens(`${requestSystemInstruction}\n${tokenTrimmed}`) > bounds.maxInputTokens) {
        tokenTrimmed = TokenEstimator.truncateToTokens(tokenTrimmed, remaining);
      }
    }
    if (seatContentFits(requestSystemInstruction, tokenTrimmed, bounds)) {
      finalPrompt = tokenTrimmed;
      if (!finalDropped.includes('low_priority_blocks')) finalDropped.push('low_priority_blocks');
      return {
        ...base,
        fits: true,
        fit: {
          strategy: 'trimmed',
          droppedBlocks: finalDropped,
          pages: 1,
          originalChars,
          sentChars: requestSystemInstruction.length + finalPrompt.length,
        },
        systemInstruction: requestSystemInstruction,
        prompt: finalPrompt,
        pages: singlePage(requestSystemInstruction, finalPrompt, input.paging?.headers.map(h => h.eventId)),
      };
    }
  }

  const blockDetail = unfitBlockDetail(requestSystemInstruction, finalPrompt, bounds);
  const trimmedDetail = finalDropped.length > 0
    ? `; trimmed=${finalDropped.join(',')}`
    : '';
  return {
    ...base,
    fits: false,
    fit: {
      strategy: 'unfit',
      droppedBlocks: finalDropped,
      pages: 1,
      originalChars,
      sentChars: 0,
    },
    systemInstruction: requestSystemInstruction,
    prompt: finalPrompt,
    pages: singlePage(requestSystemInstruction, finalPrompt, input.paging?.headers.map(h => h.eventId)),
    unfitReason:
      `content_unfit_for_model:${capabilities.provider}/${capabilities.model || 'default'} ` +
      `(${blockDetail}${trimmedDetail}; provider_limit=${bounds.maxPromptChars} chars)`,
  };
}

// ============================================================================
// Full slate paging (from fullSlatePaging.ts)
// ============================================================================

export const FULL_SLATE_PAGE_MAX_CALLS = Math.ceil(MAX_SLATE_EVENTS / 7);

/** Stage C: target games per reasoning call and the hard shard ceiling. */
export const MAX_REASONING_GAMES_PER_CALL = 8;
export const MAX_REASONING_GAMES_HARD_CAP = 10;

export interface FullSlatePagePlan {
  index: number;
  total: number;
  eventIds: string[];
  headersText: string;
  dossierText: string;
  /** Page-local manager context frame when the shared frame is split across pages. */
  frameText?: string;
  prompt: string;
  dossierSectionsIncluded: number;
  dossierFullSectionsIncluded: number;
  dossierTruncated: boolean;
  rIdCount: number;
  coveredEventIds: string[];
  gapEventIds: string[];
  fundamentalsGapEventIds: string[];
  marketGapEventIds: string[];
  dataGaps: DossierDataGap[];
}

export interface FullSlatePlanInput {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  systemInstruction: string;
  /** L59: optional different system instruction for the first page (e.g. persona block). */
  firstPageSystemInstruction?: string;
  maxPromptChars: number;
  maxInputTokens?: number;
  /** Total estimated input tokens across all pages (TPM budget), checked after packing. */
  maxTotalInputTokens?: number;
  /** Text appended after `prompt` at execution time (scorecard instruction), checked against budget. */
  reservedSuffix?: string;
  /** Empty tool registry JSON (`[]`) reserve used by assertPromptFits. */
  toolSchemaChars?: number;
  /** L77: keep wrapper compaction savings out of the dossier room so field caps stay stable. */
  dossierCharReserve?: number;
  /** Reject pages that would shrink compact dossier fields; forces smaller pages instead of dropping data. */
  preserveFullFields?: boolean;
  maxPages?: number;
  /** Cap games per page so every page keeps useful dossier detail instead of one-page stuffing. */
  maxGamesPerPage?: number;
  /** Cap options shown in each page header; the per-game dossier Rows line still carries all rows. */
  headerOptionsLimit?: number;
  blockedTrapText?: string;
  composePrompt: (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }) => string;
}

export interface FullSlatePlanResult {
  pages: FullSlatePagePlan[];
  fullHeadersText: string;
  allEventIds: string[];
  coveredEventIds: string[];
  gapEventIds: string[];
  fundamentalsGapEventIds: string[];
  marketGapEventIds: string[];
  dataGaps: DossierDataGap[];
}

export function countDistinctRowIds(text: string): number {
  const matches = String(text || '').match(/\bR\d+\b/g);
  return matches ? new Set(matches).size : 0;
}

function compactWhitespace(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** L27c/L77: keep every R# row and fact but drop punctuation-only separators on tight pages. */
function compactRowsText(value: unknown): string {
  const compact = compactWhitespace(value).replace(/\s*\|\s*/g, '|');
  return compact
    .replace(/\bR(\d+)\s*:\s*/g, 'R$1 ')
    .replace(/\|\s*(?=R\d+\b)/g, '  ')
    .replace(/\|/g, ' ');
}

/**
 * Full-board rows: keep every board option (id, market, line, and price) from the
 * game header, and append any dossier row ids the header does not carry. Used on
 * every seat's paged prompt so prices and lines never disappear behind a page split.
 */
export function rowsWithBoardPrices(header: GameHeader, fallbackRows?: string): string {
  const fairByRow = getVigFreeMarketProbabilitiesByRow(header);
  const opts = (header?.options || [])
    .map(opt => {
      const id = String(opt?.id || '').trim();
      const text = compactWhitespace(opt?.text || '');
      if (!id && !text) return '';
      if (!id) return text;
      if (!text || text.toUpperCase() === id.toUpperCase()) return id;
      const rowText = new RegExp(`^${id}(?:\\b|\\s|[:|])`, 'i').test(text) ? text : `${id} ${text}`;
      const fair = fairByRow.get(id.toUpperCase());
      return fair !== undefined && !/\bmkt\s*=/i.test(rowText)
        ? `${rowText} mkt=${fair.toFixed(1)}%`
        : rowText;
    })
    .filter(Boolean);
  if (opts.length === 0) return String(fallbackRows || '').trim();
  const optionIds = new Set<string>();
  for (const row of opts) {
    const m = row.match(/\bR\d+\b/i);
    if (m) optionIds.add(m[0].toUpperCase());
  }
  const extras = String(fallbackRows || '')
    .split(/\s*\|\s*/)
    .map(part => part.trim())
    .filter(Boolean)
    .filter(part => {
      const m = part.match(/\bR\d+\b/i);
      return !m || !optionIds.has(m[0].toUpperCase());
    });
  return [...opts, ...extras].join(' | ');
}

/** Ensures every header on the full board has one enriched entry with all board rows and prices. */
export function buildFullBoardEntries(
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[]
): UnifiedGameDossierEntry[] {
  const entryById = new Map<string, UnifiedGameDossierEntry>();
  for (const entry of entries || []) {
    if (entry?.eventId && !entryById.has(entry.eventId)) entryById.set(entry.eventId, entry);
  }
  const fullHeaders = (headers || []).slice(0, MAX_SLATE_EVENTS);
  return fullHeaders.map(header => {
    const base = entryById.get(header.eventId) || buildFallbackEntry(header);
    const rows = rowsWithBoardPrices(header, base.rows);
    return rows === (base.rows || '') ? base : { ...base, rows };
  });
}

function trimCompactText(value: string, maxChars: number): string {
  const text = compactWhitespace(value);
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  const hard = text.slice(0, maxChars - 1);
  const cut = Math.max(
    hard.lastIndexOf(' | '),
    hard.lastIndexOf('; '),
    hard.lastIndexOf(', '),
    hard.lastIndexOf(' ')
  );
  const base = cut >= Math.floor(maxChars * 0.5) ? hard.slice(0, cut) : hard;
  return `${base.trimEnd()}…`;
}

function compactFundamentalsText(entry: UnifiedGameDossierEntry): string {
  const compressed = compactWhitespace(
    compressDossierPillarSummary('get_matchup_fundamentals', entry.fundamentals || 'Unavailable')
  );
  if (!compressed || /^unavailable$/i.test(compressed)) return 'Unavailable';
  const records = Array.from(compressed.matchAll(/W-L\s*([0-9]+-[0-9]+)/gi)).map(m => m[1]);
  const l5 = Array.from(compressed.matchAll(/L5:\s*([0-9]+-[0-9]+)/gi)).map(m => m[1]);
  const net = Array.from(compressed.matchAll(/Net Margin\s*([+-]?[0-9.]+)/gi)).map(m => m[1]);
  const parts: string[] = [];
  if (records.length > 0) parts.push(`W-L ${records.join('/')}`);
  if (l5.length > 0) parts.push(`L5 ${l5.join('/')}`);
  if (net.length > 0) parts.push(`Net Margin ${net.join('/')}`);
  return parts.length > 0 ? parts.join(' ') : compressed;
}

interface CompactInjuryFields {
  compressed: string;
  healthCore: string;
  healthShort: string;
  healthTag: string;
  summaryShort: string;
  summaryCompressed: string;
  summaryUltra: string;
}

const INJURY_UNKNOWN_REASON_WORDS: Record<string, string> = {
  feed_reported_no_injuries: 'feed reported no injuries',
  feed_reported_zero_injury_counts: 'feed reported zero injury counts',
  feed_reported_no_injury_report: 'feed reported no injury report',
  feed_reported_no_injury_rows: 'feed reported no injury rows',
  missing_injury_data: 'missing injury data',
  empty_feed: 'empty feed',
  injury_data_unavailable: 'injury data unavailable',
};

/** Short readable words for the normalized unknown-injury reason code. */
function readableInjuryUnknownReason(reason: unknown): string {
  const raw = compactWhitespace(reason);
  if (!raw) return '';
  const primary = raw.split(':')[0]!.trim().toLowerCase();
  if (INJURY_UNKNOWN_REASON_WORDS[primary]) return INJURY_UNKNOWN_REASON_WORDS[primary]!;
  const words = primary.replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (words) return words;
  return raw.replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function compactInjuryFields(entry: UnifiedGameDossierEntry): CompactInjuryFields {
  const normalized = normalizeInjurySummary(
    entry.injuries,
    entry.injuryStatusReason || 'missing_injury_data: no injury read carried for this game'
  );
  const hasPresentInjuryStatus =
    normalized.state === 'available' ||
    /\b(?:OUT|DOUBTFUL|QUESTIONABLE|PROBABLE|IR|INJURED\s+RESERVE|SUSPENDED)\b/i.test(normalized.text);
  const unknownReason = readableInjuryUnknownReason(normalized.reason || entry.injuryStatusReason);
  const unknownLine = unknownReason
    ? `Injury status: unknown (${unknownReason})`
    : 'Injury status: unknown';
  const compressed = hasPresentInjuryStatus
    ? compactWhitespace(compressDossierPillarSummary('get_injury_and_roster_delta', normalized.text))
    : unknownLine;
  const healthRaw = compressed.match(/Health\s*Balance:\s*([^|\n]+)/i)?.[1]?.trim() || '';
  const healthShort = compactWhitespace(healthRaw.replace(/\s*\([^)]*\)/g, ' ')) || healthRaw;
  const healthTag = compactWhitespace(healthShort.split(/\s+/)[0] || healthShort);
  const summaryRaw = compressed.match(/Summary:\s*([^|\n]+)/i)?.[1]?.trim() || '';
  const summaryShort = compactWhitespace(summaryRaw
    .replace(/\bHome\b[^()|]*\(([^)]*)\)/i, 'H ($1)')
    .replace(/\bAway\b[^()|]*\(([^)]*)\)/i, 'A ($1)'));
  const summaryCompressed = compactWhitespace(summaryShort
    .replace(/\b(\d+)\s+OUT\b/g, '$1O')
    .replace(/\b(\d+)\s+Q\b/g, '$1Q'));
  const summaryCounts = Array.from(summaryRaw.matchAll(/\(([^)]*)\)/g))
    .map(m => compactWhitespace((m[1] || '')
      .replace(/\b(\d+)\s+OUT\b/gi, '$1O')
      .replace(/\b(\d+)\s+Q\b/gi, '$1Q')
      .replace(/,\s*/g, ' ')
      .replace(/\s+/g, ' ')))
    .map(s => s.replace(/\b(\d+O)\s+(\d+Q)\b/g, '$1$2'))
    .filter(Boolean);
  const summaryUltra = summaryCounts.length >= 2
    ? summaryCounts.slice(0, 2).join(' vs ')
    : compactWhitespace(summaryCompressed.replace(/[(),]/g, ' '));
  return { compressed, healthCore: healthRaw, healthShort, healthTag, summaryShort, summaryCompressed, summaryUltra };
}

function minimumInjuryText(fields: CompactInjuryFields): string {
  if (fields.healthCore) {
    return `Health Balance: ${fields.healthTag || fields.healthShort || fields.healthCore}`;
  }
  if (fields.summaryShort) {
    const summary = fields.summaryUltra || fields.summaryCompressed || fields.summaryShort;
    return `Summary: ${summary}`;
  }
  return fields.compressed || formatInjuryUnknown('missing_injury_data: no injury read carried for this game');
}

function formatInjuryForCap(fields: CompactInjuryFields, cap: number): string {
  const safeCap = Math.max(1, Math.floor(cap));
  if (!fields.healthCore && !fields.summaryShort) {
    return trimCompactText(fields.compressed || formatInjuryUnknown('missing_injury_data: no injury read carried for this game'), safeCap);
  }
  const healthVariants: string[] = [];
  const addHealth = (value: string) => {
    if (!value) return;
    const label = `Health Balance: ${value}`;
    if (!healthVariants.includes(label)) healthVariants.push(label);
  };
  if (fields.healthCore) {
    addHealth(fields.healthCore);
    if (fields.healthShort) addHealth(fields.healthShort);
    if (fields.healthTag) addHealth(fields.healthTag);
  }
  const summaryVariants = [fields.summaryShort, fields.summaryCompressed, fields.summaryUltra].filter(Boolean);
  const summaryFull = fields.summaryShort ? `Summary: ${fields.summaryShort}` : '';
  if (healthVariants[0] && summaryFull) {
    const full = `${summaryFull} ${healthVariants[0]}`;
    if (full.length <= safeCap) return full;
    const healthFirst = `${healthVariants[0]} ${summaryFull}`;
    if (healthFirst.length <= safeCap) return healthFirst;
  }
  for (const health of healthVariants) {
    if (health.length > safeCap) continue;
    for (const summary of summaryVariants) {
      const candidate = `${health} Summary: ${summary}`;
      if (candidate.length <= safeCap) return candidate;
    }
  }
  const health = [...healthVariants].reverse().find(h => h.length <= safeCap);
  if (health) return health;
  if (healthVariants.length > 0) {
    // Even the shortest health label does not fit: keep its label/prefix, never Summary-only.
    const shortest = healthVariants[healthVariants.length - 1] || healthVariants[0]!;
    return trimCompactText(shortest, safeCap);
  }
  for (const summary of summaryVariants) {
    const candidate = `Summary: ${summary}`;
    if (candidate.length <= safeCap) return candidate;
  }
  return trimCompactText(fields.compressed || (fields.summaryShort ? `Summary: ${fields.summaryShort}` : formatInjuryUnknown('missing_injury_data: no injury read carried for this game')), safeCap);
}

interface CompactMarketFields {
  compressed: string;
  priceFull: string;
  priceShort: string;
  priceUltra: string;
  steamFull: string;
  steamShort: string;
  steamUltra: string;
  againstFull: string;
  againstShort: string;
  divergenceFull: string;
  divergenceShort: string;
}

function compactMarketPrice(raw: string): { short: string; ultra: string } {
  const normalized = compactWhitespace(raw);
  if (!normalized) return { short: '', ultra: '' };
  const short = compactWhitespace(normalized.replace(/\b(home|away)\s+[^\d+-]*?(?=\s*[+-]?\d)/gi, '$1 '));
  const ultraRaw = compactWhitespace(short
    .replace(/\b(?:Spread|Open|Current|Latest|Line|home|away)\b:?/gi, ' ')
    .replace(/\s*->\s*/g, '->'));
  // Collapse an unchanged open/current line (e.g. "-1.5 -> -1.5 (-110/-110)").
  const ultra = ultraRaw
    .replace(/^(-?\d+(?:\.\d+)?)->\1(?=\s|\()/, '$1')
    .replace(/\(([+-]?\d+)\/\1\)/g, '($1)')
    .replace(/^(-?\d+(?:\.\d+)?)\s*(\([^)]*\))->(-?\d+(?:\.\d+)?)\s*\2$/, '$1->$3 $2');
  return { short: short || normalized, ultra: ultra || short || normalized };
}

function compactMarketFields(entry: UnifiedGameDossierEntry, includeAllPriceSegments: boolean = false): CompactMarketFields {
  const compressed = compactWhitespace(
    compressDossierPillarSummary('get_market_movement', entry.market || 'Unavailable')
  );
  const usable = Boolean(compressed) && !/^(?:unavailable|none|n\/a|no data|unknown)$/i.test(compressed);
  const segments = compressed.split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  const isPriceSegment = (segment: string): boolean =>
    /^(?:Open|Spread|Current|Line|Latest):/i.test(segment) ||
    /^(?:ML|SPR|TOT|Moneyline|Spread|Total)\b/i.test(segment) ||
    /\b(?:Open|Current|Spread|Line)\s*:.*[+-]?\d/i.test(segment);
  const priceSegments = includeAllPriceSegments ? segments.filter(isPriceSegment) : [];
  const compactExtraPriceSegment = (segment: string): string => {
    const tagMatch = segment.match(/^(ML|SPR|TOT|Moneyline|Spread|Total|Open|Current|Line|Latest)\b:?/i);
    const rawTag = tagMatch?.[1] || '';
    const tag = /^(?:Moneyline)$/i.test(rawTag)
      ? 'ML'
      : /^(?:Total)$/i.test(rawTag)
        ? 'TOT'
        : /^(?:Spread)$/i.test(rawTag)
          ? 'SPR'
          : rawTag;
    let tail = tagMatch ? segment.slice(tagMatch[0].length) : segment;
    tail = tail
      .replace(/\b(?:ml_home|ml_away|home|away)\b/gi, ' ')
      .replace(/\([^)]*\)/g, '')
      .replace(/[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)*/g, (words) => {
        const clean = words.trim();
        return /^(?:O|U|Over|Under)$/i.test(clean) ? clean : '';
      })
      .replace(/\s+/g, ' ')
      .replace(/\s*([/()])\s*/g, '$1')
      .replace(/\s*([+-]\d)/g, ' $1')
      .trim();
    return `${tag ? `${tag} ` : ''}${tail}`.trim();
  };
  // Full-board critics can request every snapshot price line (ML, SPR, TOT, and
  // Open/Current movement pairs). Picking only one segment made spread/total rows
  // compare against the moneyline or an open line, which reads as line movement on
  // every row. Extra price lines are compacted (no team names) and opt-in so tight
  // proposer pages keep their existing budget.
  const primaryPriceSegment = includeAllPriceSegments && priceSegments.length > 0
    ? priceSegments[0]!
    : (segments.find(s => /^Open:/i.test(s)) ||
      segments.find(s => /^Spread:/i.test(s)) ||
      segments.find(s => /^Current:/i.test(s)) ||
      segments.find(s => /^Line:/i.test(s)) ||
      segments.find(s => /\b(?:Open|Current|Spread|Line)\s*:.*[+-]?\d/i.test(s)) ||
      '');
  const extraPriceText = includeAllPriceSegments
    ? priceSegments.slice(1).map(compactExtraPriceSegment).filter(Boolean).join(' | ')
    : '';
  const priceSegment = [primaryPriceSegment, extraPriceText].filter(Boolean).join(' | ');
  const price = compactMarketPrice(priceSegment);
  const steamSegment = segments.find(s => /^Steam:/i.test(s)) || segments.find(s => /\bSteam:/i.test(s)) || '';
  const steamAt = steamSegment.search(/\bSteam:/i);
  const steamFull = steamAt > 0 ? steamSegment.slice(steamAt).trim() : steamSegment;
  let steamShort = compactWhitespace(steamFull.replace(/\s*\([^)]*\)/g, ' ')) || steamFull;
  if (steamShort.length > 30) {
    // Directional steam with long team names: keep direction + side, drop the prose.
    const compactDirection = steamShort.match(/^(Steam:\s*(?:TOWARD|AGAINST)\s+(?:home|away))/i)?.[1];
    if (compactDirection) steamShort = compactDirection;
  }
  const directionMatch = steamFull.match(/\b(TOWARD|AGAINST)\b/i);
  const sideMatch = steamFull.match(/\b(home|away)\b/i);
  const neutralMatch = steamFull.match(/\bSteam:\s*(neutral)\b/i);
  const steamUltra = !steamFull
    ? ''
    : neutralMatch
      ? `Steam: ${neutralMatch[1]}`
      : directionMatch
        ? `Steam: ${directionMatch[1]!.toUpperCase()}${sideMatch ? ` ${sideMatch[1]!.toLowerCase()}` : ''}`
        : steamShort;
  const againstFull = segments.find(s => /^AGAINST\b:?/i.test(s)) || '';
  const againstShort = compactWhitespace(againstFull.replace(/\s*\([^)]*\)/g, ' ')) || againstFull;
  const divergenceSegment = segments.find(s => /^Divergence:/i.test(s)) || segments.find(s => /\bDivergence:/i.test(s)) || '';
  const divergenceAt = divergenceSegment.search(/\bDivergence:/i);
  const rawDivergenceFull = divergenceAt > 0 ? divergenceSegment.slice(divergenceAt).trim() : divergenceSegment;
  const divergenceFallback = usable ? 'Divergence: none' : '';
  const divergenceFull = rawDivergenceFull || divergenceFallback;
  const divergenceShort = rawDivergenceFull
    ? (compactWhitespace(rawDivergenceFull.replace(/\s*\[[^\]]*\]\s*$/g, ' ')) || rawDivergenceFull)
    : divergenceFallback;
  const steamFallback = usable && !steamFull ? 'Steam: none' : '';
  return {
    compressed,
    priceFull: priceSegment,
    priceShort: price.short,
    priceUltra: price.ultra,
    steamFull: steamFull || steamFallback,
    steamShort: steamShort || steamFallback,
    steamUltra: steamUltra || steamShort || steamFallback,
    againstFull,
    againstShort,
    divergenceFull,
    divergenceShort
  };
}

function minimumMarketText(fields: CompactMarketFields): string {
  const price = fields.priceUltra || fields.priceShort || fields.priceFull;
  const steam = fields.steamShort || fields.steamUltra || fields.steamFull;
  const divergence = fields.divergenceShort || fields.divergenceFull;
  const parts = [price, steam, divergence].filter(Boolean);
  if (parts.length > 0) return parts.join(' ');
  return trimCompactText(fields.compressed || 'Unavailable', 32);
}

function formatMarketForCap(fields: CompactMarketFields, cap: number): string {
  const safeCap = Math.max(1, Math.floor(cap));
  const dedupe = (values: string[]): string[] => values.filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);
  // Compact variants come first so every mandatory Market signal fits before richer prose.
  const priceVariants = dedupe([fields.priceUltra, fields.priceShort, fields.priceFull]);
  const steamVariants = dedupe([fields.steamShort, fields.steamUltra, fields.steamFull]);
  const divergenceVariants = dedupe([fields.divergenceShort, fields.divergenceFull]);
  const againstVariants = dedupe([fields.againstShort, fields.againstFull]);
  const groupChoices = [
    [{ v: '', rank: 0 }, ...priceVariants.map((v, i) => ({ v, rank: i + 1 }))],
    [{ v: '', rank: 0 }, ...steamVariants.map((v, i) => ({ v, rank: i + 1 }))],
    [{ v: '', rank: 0 }, ...divergenceVariants.map((v, i) => ({ v, rank: i + 1 }))]
  ];
  const againstChoices = [{ v: '', rank: 0 }, ...againstVariants.map((v, i) => ({ v, rank: i + 1 }))];
  const combos: Array<{ joined: string; signals: number; rank: number; hasAgainst: boolean }> = [];
  for (const price of groupChoices[0]!) {
    for (const steam of groupChoices[1]!) {
      for (const divergence of groupChoices[2]!) {
        for (const against of againstChoices) {
          if (against.v && !steam.v) continue;
          const parts = [price.v, steam.v, against.v, divergence.v].filter(Boolean);
          if (parts.length === 0) continue;
          const joined = parts.join(' ');
          if (joined.length > safeCap) continue;
          combos.push({
            joined,
            signals: (price.v ? 1 : 0) + (steam.v ? 1 : 0) + (divergence.v ? 1 : 0),
            rank: price.rank + steam.rank + divergence.rank,
            hasAgainst: Boolean(against.v)
          });
        }
      }
    }
  }
  combos.sort((a, b) =>
    b.signals - a.signals ||
    a.rank - b.rank ||
    Number(b.hasAgainst) - Number(a.hasAgainst) ||
    a.joined.length - b.joined.length
  );
  if (combos.length > 0) return combos[0]!.joined;
  const minimal = minimumMarketText(fields);
  if (minimal.length <= safeCap) return minimal;
  const fallbackCandidates = [
    fields.priceUltra,
    fields.priceShort,
    fields.priceFull,
    fields.steamShort,
    fields.steamUltra,
    fields.steamFull,
    fields.divergenceShort,
    fields.divergenceFull,
    fields.compressed || 'Unavailable'
  ].filter(Boolean);
  for (const candidate of fallbackCandidates) {
    if (candidate.length <= safeCap) return candidate;
  }
  return trimCompactText(fields.priceUltra || fields.priceShort || fields.priceFull || fields.steamShort || fields.divergenceShort || fields.compressed || 'Unavailable', safeCap);
}

export interface TightPageDossierResult {
  text: string;
  sectionsIncluded: number;
  fullSectionsIncluded: number;
  truncated: boolean;
}

/**
 * L27 compact page dossier: keeps every game's section, Rows mapping, health balance,
 * and steam/divergence signals while dropping long prose so a tight provider can
 * cover 5-7 games per call. Used only for split pages; single-prompt seats keep the
 * full dossier formatter.
 */
export function formatTightFullSlateDossier(
  entries: UnifiedGameDossierEntry[],
  maxChars: number,
  options?: { includeAllPriceSegments?: boolean; allowShrink?: boolean }
): TightPageDossierResult | null {
  const allowShrink = options?.allowShrink !== false;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null;
  const metas = entries.map(entry => {
    const header = `=== GAME DOSSIER: ${entry.eventId} ===`;
    const rowsText = compactWhitespace(entry.rows || '');
    const rowsLine = rowsText ? `Rows: ${rowsText}` : '';
    const venueText = compactWhitespace(entry.venue || '');
    const venueLine = venueText ? `Venue: ${venueText}` : '';
    const asOfText = compactWhitespace(entry.asOf || '');
    const asOfLine = asOfText ? `As of: ${asOfText}` : '';
    const gapLine = formatDossierGapLine(
      getDossierEntryGaps(entry),
      entry.gapNotes,
      entry.fundamentalsUnavailableReason
    );
    const fixedLen = header.length
      + (rowsLine ? 1 + rowsLine.length : 0)
      + (venueLine ? 1 + venueLine.length : 0)
      + (asOfLine ? 1 + asOfLine.length : 0)
      + (gapLine ? 1 + gapLine.length : 0)
      + 35;
    return {
      entry,
      header,
      rowsLine,
      venueLine,
      asOfLine,
      gapLine,
      fixedLen,
      fundFull: compactFundamentalsText(entry),
      injury: compactInjuryFields(entry),
      market: compactMarketFields(entry, options?.includeAllPriceSegments === true)
    };
  });
  const fixedTotal = metas.reduce((sum, meta) => sum + meta.fixedLen, 0) + (metas.length - 1) * 2;
  const valueBudget = maxChars - fixedTotal;
  const injuryFields = metas.map(meta => meta.injury);
  const marketFields = metas.map(meta => meta.market);
  const caps = metas.map((meta, i) => ({
    fund: allowShrink ? Math.min(meta.fundFull.length, 240) : meta.fundFull.length,
    inj: allowShrink
      ? Math.max(1, minimumInjuryText(injuryFields[i]!).length)
      : Math.max(1, injuryFields[i]!.summaryUltra?.length ? (`Health Balance: ${injuryFields[i]!.healthShort || injuryFields[i]!.healthCore || ''} Summary: ${injuryFields[i]!.summaryUltra}`).length : minimumInjuryText(injuryFields[i]!).length),
    mkt: allowShrink
      ? Math.max(1, minimumMarketText(marketFields[i]!).length)
      : Math.max(1, [marketFields[i]!.priceUltra || marketFields[i]!.priceShort || marketFields[i]!.priceFull, marketFields[i]!.steamShort || marketFields[i]!.steamUltra || marketFields[i]!.steamFull, marketFields[i]!.divergenceShort || marketFields[i]!.divergenceFull].filter(Boolean).join(' ').length)
  }));
  const totalCaps = () => caps.reduce((sum, cap) => sum + cap.fund + cap.inj + cap.mkt, 0);
  let assigned = totalCaps();
  if (assigned > valueBudget) {
    if (!allowShrink) return null;
    // Mandatory signals are fixed; shrink fundamentals first so Health Balance, prices,
    // and Divergence survive instead of triggering the matchup-header fallback.
    let excess = assigned - valueBudget;
    for (const floor of [48, 32, 20, 12, 8, 4, 0]) {
      let changed = true;
      while (excess > 0 && changed) {
        changed = false;
        for (const cap of caps) {
          if (cap.fund > floor && excess > 0) {
            const take = Math.min(cap.fund - floor, excess, Math.max(1, Math.ceil(excess / caps.length)));
            cap.fund -= take;
            excess -= take;
            changed = true;
          }
        }
      }
      if (excess <= 0) break;
    }
    if (excess > 0) return null;
    assigned = totalCaps();
  }
  let spare = Math.max(0, valueBudget - assigned);
  const raiseCaps = (targets: number[], key: 'fund' | 'inj' | 'mkt') => {
    if (spare <= 0) return;
    let active = targets
      .map((target, i) => ({ i, target }))
      .filter(item => item.target > caps[item.i]![key]);
    while (spare > 0 && active.length > 0) {
      const share = Math.max(1, Math.floor(spare / active.length));
      const nextActive: typeof active = [];
      for (const item of active) {
        if (spare <= 0) break;
        const cap = caps[item.i]!;
        const delta = Math.max(0, item.target - cap[key]);
        if (delta <= 0) continue;
        const add = Math.min(delta, share, spare);
        cap[key] += add;
        spare -= add;
        if (cap[key] < item.target) nextActive.push(item);
      }
      if (nextActive.length === 0) break;
      active = nextActive;
    }
  };
  // 1) Compact prices + Steam + Divergence on every Market line.
  raiseCaps(metas.map((meta, i) => {
    const market = marketFields[i]!;
    const price = market.priceUltra || market.priceShort || market.priceFull;
    const steam = market.steamShort || market.steamUltra || market.steamFull;
    const divergence = market.divergenceShort || market.divergenceFull;
    const parts = [price, steam, divergence].filter(Boolean);
    return Math.max(minimumMarketText(market).length, parts.join(' ').length);
  }), 'mkt');
  // 2) Ultra-compact injury Summary counts alongside the mandatory Health Balance tag.
  // Keep this bounded so all 20 games stay within the 6,600-token Groq TPM total.
  raiseCaps(metas.map((meta, i) => {
    const injury = injuryFields[i]!;
    const health = injury.healthCore ? `Health Balance: ${injury.healthShort || injury.healthCore}` : '';
    const summary = injury.summaryUltra || injury.summaryCompressed || injury.summaryShort;
    const parts = health && summary ? [health, `Summary: ${summary}`] : health ? [health] : summary ? [`Summary: ${summary}`] : [minimumInjuryText(injury)];
    return Math.max(minimumInjuryText(injury).length, parts.join(' ').length);
  }), 'inj');
  const blocks = metas.map((meta, i) => {
    const cap = caps[i]!;
    const fund = trimCompactText(meta.fundFull, cap.fund);
    const inj = formatInjuryForCap(meta.injury, cap.inj);
    const mkt = formatMarketForCap(meta.market, cap.mkt);
    const lines = [meta.header];
    if (meta.rowsLine) lines.push(meta.rowsLine);
    if (meta.venueLine) lines.push(meta.venueLine);
    // Keep unavailable placeholders to one word so readable injury reasons stay in budget.
    const fundText = /^unavailable$/i.test(fund) ? 'none' : fund;
    const marketText = /^unavailable$/i.test(mkt) ? 'none' : mkt;
    lines.push(`Fundamentals: ${fundText}`, `Injuries: ${inj}`, `Market: ${marketText}`);
    if (meta.asOfLine) lines.push(meta.asOfLine);
    if (meta.gapLine) lines.push(meta.gapLine);
    return lines.join('\n');
  });
  const text = blocks.join('\n\n');
  if (text.length > maxChars) return null;
  return {
    text,
    sectionsIncluded: entries.length,
    fullSectionsIncluded: entries.length,
    truncated: false
  };
}

function buildFallbackEntry(header: GameHeader): UnifiedGameDossierEntry {
  const rows = rowsWithBoardPrices(header, formatCompactDossierRows(header));
  const injuryReason = 'missing_injury_data: no dossier entry for this game';
  return {
    eventId: header.eventId,
    matchup: `${header.away} @ ${header.home}`,
    sport: header.sport,
    ...(rows ? { rows } : {}),
    ...(header.modelSignal ? { modelSignal: header.modelSignal } : {}),
    fundamentals: 'Unavailable',
    injuries: formatInjuryUnknown(injuryReason),
    injuryStatus: 'unknown',
    injuryStatusReason: injuryReason,
    market: 'Unavailable',
    hasDirectionalSteam: false,
    outCountDiff: 0,
    netMarginGap: 0
  };
}

export function planFullSlatePages(input: FullSlatePlanInput): FullSlatePlanResult | null {
  const {
    headers,
    entries,
    systemInstruction,
    firstPageSystemInstruction,
    maxPromptChars,
    maxInputTokens,
    reservedSuffix = '',
    toolSchemaChars = 2,
    composePrompt
  } = input;

  if (!Array.isArray(headers) || headers.length === 0) return null;
  if (!systemInstruction || !Number.isFinite(maxPromptChars) || maxPromptChars <= 0) return null;

  const maxPages = Math.max(1, Math.min(input.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS, MAX_SLATE_EVENTS));
  const maxGamesPerPage = Math.max(1, Math.floor(input.maxGamesPerPage ?? 7));
  const entryById = new Map<string, UnifiedGameDossierEntry>();
  for (const entry of entries || []) {
    if (entry?.eventId && !entryById.has(entry.eventId)) {
      entryById.set(entry.eventId, entry);
    }
  }
  const fallbackById = new Map<string, UnifiedGameDossierEntry>();
  const actualMaxOptions = Math.max(1, ...headers.map(h => (h.options || []).length));
  const requestedHeaderOptions = input.headerOptionsLimit === undefined
    ? actualMaxOptions
    : Math.max(0, Math.floor(input.headerOptionsLimit));
  const maxHeaderOptions = Math.min(actualMaxOptions, requestedHeaderOptions);
  const renderPageHeaders = (pageHeaders: GameHeader[]): string => {
    if (maxHeaderOptions > 0) {
      return renderHeaders(pageHeaders, 1_000_000, maxHeaderOptions);
    }
    return pageHeaders.map(h => {
      // L40: pipe separators without padding save 6-10 chars/game on paged Groq prompts.
      const commence = h.commence ? `|${h.commence}` : '';
      const signal = h.modelSignal && (h.modelSignal === 'lean_home' || h.modelSignal === 'lean_away')
        ? `|model_signal=${h.modelSignal}`
        : '';
      return `event_id=${h.eventId}|${h.sport}|${h.away} @ ${h.home}${commence}${signal}`;
    }).join('\n');
  };

  const formatPageCandidate = (start: number, end: number, index: number, total: number, charBudget: number, dossierTrimChars = 0): FullSlatePagePlan | null => {
    const pageHeaders = headers.slice(start, end);
    if (pageHeaders.length === 0) return null;
    const pageEntries = pageHeaders.map(h => {
      const existing = entryById.get(h.eventId);
      if (existing) return existing;
      let fallback = fallbackById.get(h.eventId);
      if (!fallback) {
        fallback = buildFallbackEntry(h);
        fallbackById.set(h.eventId, fallback);
      }
      return fallback;
    });
    const eventIds = pageHeaders.map(h => h.eventId);
    const headersText = renderPageHeaders(pageHeaders);
    if (!headersText) return null;

    const pageSystemInstruction = start === 0 && firstPageSystemInstruction
      ? firstPageSystemInstruction
      : systemInstruction;
    const emptyPrompt = composePrompt({ headersText: '', dossierText: '', eventIds: [], index, total });
    const headerMarkerPrompt = composePrompt({ headersText: 'x', dossierText: '', eventIds: [], index, total });
    const dossierMarkerPrompt = composePrompt({ headersText: '', dossierText: 'x', eventIds: [], index, total });
    const headerWrapperOverhead = Math.max(0, headerMarkerPrompt.length - emptyPrompt.length - 1);
    const dossierWrapperOverhead = Math.max(0, dossierMarkerPrompt.length - emptyPrompt.length - 1);
    const dossierRoom = charBudget
      - pageSystemInstruction.length
      - toolSchemaChars
      - reservedSuffix.length
      - emptyPrompt.length
      - headerWrapperOverhead
      - headersText.length
      - dossierWrapperOverhead
      - Math.max(0, dossierTrimChars)
      - Math.max(0, Math.floor(input.dossierCharReserve ?? 0));
    if (dossierRoom < 60) return null;

    const compactEntries = pageEntries.map((entry, i) => {
      const header = pageHeaders[i]!;
      const rows = rowsWithBoardPrices(header, entry.rows);
      return rows ? { ...entry, rows: compactRowsText(rows) } : entry;
    });
    const formatted = input.preserveFullFields
      ? formatTightFullSlateDossier(compactEntries, dossierRoom, { allowShrink: false })
      : (formatTightFullSlateDossier(compactEntries, dossierRoom)
        || formatUnifiedPerGameDossier(compactEntries, dossierRoom, {
          preserveOrder: true,
          omitIndexHeader: true,
          compactInjuriesOnTightBudget: true,
          keepRowsOnTightBudget: true,
          ...(input.blockedTrapText ? { blockedTrapText: input.blockedTrapText } : {})
        }));
    if (!formatted) return null;
    if (!formatted.text || formatted.truncated || formatted.sectionsIncluded < pageEntries.length) return null;
    const pageCoverage = summarizeDossierCoverage(pageEntries);
    const dossierText = formatted.text;
    const prompt = composePrompt({ headersText, dossierText, eventIds, index, total });
    const totalChars = pageSystemInstruction.length + toolSchemaChars + reservedSuffix.length + prompt.length;
    if (totalChars > charBudget) return null;
    if (typeof maxInputTokens === 'number' && maxInputTokens > 0) {
      const estimatedTokens = TokenEstimator.estimatePayloadTokens(
        `${pageSystemInstruction}\n${prompt}${reservedSuffix}`
      );
      if (estimatedTokens > maxInputTokens) return null;
    }
    return {
      index,
      total,
      eventIds,
      headersText,
      dossierText,
      prompt,
      dossierSectionsIncluded: formatted.sectionsIncluded,
      dossierFullSectionsIncluded: formatted.fullSectionsIncluded ?? formatted.sectionsIncluded,
      dossierTruncated: formatted.truncated,
      rIdCount: countDistinctRowIds(`${headersText}\n${dossierText}`),
      ...pageCoverage
    };
  };

  const fullHeadersText = renderPageHeaders(headers);
  const packAtBudget = (
    charBudget: number,
    dossierTrimChars = 0,
    fixedRanges?: Array<{ start: number; end: number }>
  ): { pages: FullSlatePagePlan[]; totalEstimatedTokens: number } | null => {
    const formatRanges = (
      ranges: Array<{ start: number; end: number }>
    ): FullSlatePagePlan[] | null => {
      const total = ranges.length;
      const pages: FullSlatePagePlan[] = [];
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i]!;
        const page = formatPageCandidate(range.start, range.end, i, total, charBudget, dossierTrimChars);
        if (!page) return null;
        pages.push(page);
      }
      return pages;
    };
    const searchRanges = (
      twoDigitLabel: boolean
    ): Array<{ start: number; end: number }> | undefined => {
      // L40: backtracking fit handles uneven live slates where greedy 7-game
      // pages strand a tail and force an extra call over the TPM ceiling.
      // L87: 10-page plans use a 2-digit label ("Full Slate Part 10/10"); validate
      // candidates with that width so the final page composition still fits.
      const fitIndex = twoDigitLabel ? 9 : 0;
      const fitTotal = twoDigitLabel ? 10 : 1;
      const candidateCache = new Map<string, FullSlatePagePlan | null>();
      const isValidPage = (start: number, end: number): boolean => {
        const key = `${start}:${end}`;
        if (candidateCache.has(key)) return Boolean(candidateCache.get(key));
        const candidate = formatPageCandidate(start, end, fitIndex, fitTotal, charBudget, dossierTrimChars);
        candidateCache.set(key, candidate);
        return Boolean(candidate);
      };
      const deadStates = new Set<string>();
      const findRanges = (
        start: number,
        used: number,
        acc: Array<{ start: number; end: number }>
      ): Array<{ start: number; end: number }> | null => {
        if (start === headers.length) return acc;
        if (used >= maxPages) return null;
        const pagesLeft = maxPages - used;
        if (headers.length - start > pagesLeft * maxGamesPerPage) return null;
        const stateKey = `${start}:${used}`;
        if (deadStates.has(stateKey)) return null;
        const maxEnd = Math.min(headers.length, start + maxGamesPerPage);
        for (let end = maxEnd; end > start; end--) {
          const remaining = headers.length - end;
          if (remaining > (pagesLeft - 1) * maxGamesPerPage) continue;
          if (!isValidPage(start, end)) continue;
          const found = findRanges(end, used + 1, [...acc, { start, end }]);
          if (found) return found;
        }
        deadStates.add(stateKey);
        return null;
      };
      return findRanges(0, 0, []) || undefined;
    };

    let ranges = fixedRanges;
    let pages: FullSlatePagePlan[] | null = null;
    if (ranges) {
      pages = formatRanges(ranges);
    } else {
      // Validate candidates with the widest 2-digit page label ("10/10") so a
      // valid plan can never fail final composition because the real total label is wider.
      ranges = searchRanges(true);
      if (ranges) pages = formatRanges(ranges);
    }
    if (!ranges || !pages || pages.length === 0) return null;

    const totalEstimatedTokens = pages.reduce(
      (sum, page) => {
        const pageSystemInstruction = page.index === 0 && firstPageSystemInstruction
          ? firstPageSystemInstruction
          : systemInstruction;
        return sum + TokenEstimator.estimatePayloadTokens(`${pageSystemInstruction}\n${page.prompt}${reservedSuffix}`);
      },
      0
    );
    return { pages, totalEstimatedTokens };
  };

  const totalLimit = typeof input.maxTotalInputTokens === 'number' && input.maxTotalInputTokens > 0
    ? input.maxTotalInputTokens
    : undefined;
  const buildPlanResult = (packed: { pages: FullSlatePagePlan[] }): FullSlatePlanResult => ({
    pages: packed.pages,
    fullHeadersText,
    allEventIds: headers.map(h => h.eventId),
    coveredEventIds: Array.from(new Set(packed.pages.flatMap(p => p.coveredEventIds))),
    gapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.gapEventIds))),
    fundamentalsGapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.fundamentalsGapEventIds))),
    marketGapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.marketGapEventIds))),
    dataGaps: packed.pages.flatMap(p => p.dataGaps)
  });

  let charBudget = maxPromptChars;
  for (let attempt = 0; attempt < 4; attempt++) {
    const packed = packAtBudget(charBudget);
    if (!packed) return null;
    if (!totalLimit || packed.totalEstimatedTokens <= totalLimit) {
      return buildPlanResult(packed);
    }
    // First trim optional compact-dossier detail on the same page ranges. Shrinking the
    // page charBudget can split a 3-page plan into 4 pages; the extra system/prompt
    // overhead then raises total TPM tokens and can make the plan impossible. Fixed
    // ranges + dossier trim reduce tokens while keeping every game, row, and signal.
    const ranges: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const page of packed.pages) {
      const count = page.eventIds.length;
      ranges.push({ start: cursor, end: cursor + count });
      cursor += count;
    }
    if (cursor === headers.length) {
      const trimSteps = [24, 48, 96, 160, 256, 384, 512, 768];
      for (let trimIndex = 0; trimIndex < trimSteps.length; trimIndex++) {
        const trim = trimSteps[trimIndex]!;
        const trimmed = packAtBudget(charBudget, trim, ranges);
        if (trimmed && trimmed.totalEstimatedTokens <= totalLimit) return buildPlanResult(trimmed);
        // L40b: uneven pages can require a different split even when the first ranges fail the cap.
        // Re-run the range search only at a few trim depths; it is much more expensive than fixed ranges.
        if (trimIndex % 2 === 1 || trimIndex === trimSteps.length - 1) {
          const alt = packAtBudget(charBudget, trim);
          if (alt && alt.totalEstimatedTokens <= totalLimit) return buildPlanResult(alt);
        }
      }
    }
    const ratio = Math.min(0.95, Math.max(0.78, (totalLimit / packed.totalEstimatedTokens) * 0.98));
    const nextBudget = Math.floor(charBudget * ratio);
    if (nextBudget < 3000 || nextBudget >= charBudget) break;
    charBudget = nextBudget;
  }
  return null;
}

export interface ScorecardPageMergeInput {
  seat: string;
  results: Array<ScorecardSeatResult<AnalystScorecard>>;
  eventIdsByPage: string[][];
  /** L28: only games with real dossier backing count as covered. */
  coveredEventIdsByPage?: string[][];
}

function collectPageCoveredEventIds(
  results: Array<{ coveredEventIds?: string[] }>,
  coveredEventIdsByPage?: string[][],
): string[] {
  const covered = new Set<string>();
  results.forEach((result, index) => {
    const explicit = coveredEventIdsByPage?.[index];
    const ids = Array.isArray(explicit)
      ? explicit
      : (Array.isArray(result?.coveredEventIds) ? result.coveredEventIds : []);
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) covered.add(clean);
    }
  });
  return Array.from(covered);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Merges per-page scorecards into one seat scorecard. At most 8 picks are kept:
 * when the pages return more than 8, picks are taken round-robin across pages
 * (highest-confidence page first) so no page is silently dropped.
 */
export function mergeScorecardSeatPages(input: ScorecardPageMergeInput): ScorecardSeatResult<AnalystScorecard> {
  const { seat, results, eventIdsByPage, coveredEventIdsByPage } = input;
  const coveredEventIds = collectPageCoveredEventIds(results, coveredEventIdsByPage);
  const toolEvidence = results
    .map(r => r.toolEvidence || '')
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
  const repaired = results.some(r => r.repaired === true);
  const pageRows = results.map((result, index) => ({
    index,
    result,
    scorecard: result.scorecard,
    eventIds: eventIdsByPage[index]?.length ? eventIdsByPage[index]! : (result.coveredEventIds || [])
  }));
  const validPages = pageRows.filter((p): p is typeof p & { scorecard: AnalystScorecard } => Boolean(p.scorecard));

  if (validPages.length === 0) {
    const unstructured = pageRows
      .map(p => p.result.unstructured || '')
      .filter(Boolean)
      .join(' ')
      .trim()
      .slice(0, 600);
    return {
      seat,
      unstructured: unstructured || 'No valid scorecard returned for the full slate.',
      repaired,
      coveredEventIds,
      toolEvidence
    };
  }

  const pageConfidence = (page: (typeof validPages)[number]): number => {
    const value = Number(page.scorecard.confidence);
    return Number.isFinite(value) ? clamp01(value) : 0;
  };
  const confidenceOrder = [...validPages].sort((a, b) =>
    pageConfidence(b) - pageConfidence(a) || a.index - b.index
  );
  const pageByIndex = new Map(validPages.map(p => [p.index, p] as const));

  type PickSelection = { pageIndex: number; pickIndex: number; pick: AnalystScorecard['picks'][number] };
  const totalPicks = validPages.reduce((sum, p) => sum + p.scorecard.picks.length, 0);
  let selected: PickSelection[] = [];
  if (totalPicks <= 8) {
    for (const page of validPages) {
      page.scorecard.picks.forEach((pick, pickIndex) => {
        selected.push({ pageIndex: page.index, pickIndex, pick });
      });
    }
  } else {
    let round = 0;
    while (selected.length < 8 && round < 8) {
      let added = false;
      for (const ordered of confidenceOrder) {
        const pick = ordered.scorecard.picks[round];
        if (!pick) continue;
        selected.push({ pageIndex: ordered.index, pickIndex: round, pick });
        added = true;
        if (selected.length >= 8) break;
      }
      if (!added) break;
      round++;
    }
    selected.sort((a, b) => a.pageIndex - b.pageIndex || a.pickIndex - b.pickIndex);
  }
  const seenRows = new Set<string>();
  const picks: AnalystScorecard['picks'] = [];
  for (const entry of selected) {
    const row = String(entry.pick?.row || '').toUpperCase();
    if (!row || seenRows.has(row)) continue;
    seenRows.add(row);
    picks.push(entry.pick);
    if (picks.length >= 8) break;
  }

  let parlay: AnalystScorecard['parlay'] | undefined;
  for (const page of confidenceOrder) {
    const candidate = page.scorecard.parlay;
    if (!candidate || !Array.isArray(candidate.rows) || candidate.rows.length === 0) continue;
    const rows = candidate.rows.filter(row => Boolean(String(row || '').trim()));
    if (rows.length === 0) continue;
    parlay = { rows, targetFit: candidate.targetFit };
    break;
  }

  const weightTotal = validPages.reduce((sum, p) => sum + Math.max(1, p.eventIds.length), 0);
  const confidence = clamp01(
    validPages.reduce((sum, p) => sum + pageConfidence(p) * Math.max(1, p.eventIds.length), 0) / Math.max(1, weightTotal)
  );
  const edgePages = validPages.filter(p => typeof (p.scorecard as any).edge === 'number' && Number.isFinite((p.scorecard as any).edge));
  const edgeWeight = edgePages.reduce((sum, p) => sum + Math.max(1, p.eventIds.length), 0);
  const edge = edgePages.length > 0
    ? roundTo(
        edgePages.reduce((sum, p) => sum + Number((p.scorecard as any).edge) * Math.max(1, p.eventIds.length), 0) /
          Math.max(1, edgeWeight),
        2
      )
    : undefined;

  const risks = validPages
    .map(p => String((p.scorecard as any).key_risk || '').trim())
    .filter(Boolean);
  const missingPages = pageRows.filter(p => !p.scorecard).map(p => `part ${p.index + 1}`);
  if (missingPages.length > 0) risks.push(`${missingPages.join(', ')} unparsed`);
  const keyRisk = (Array.from(new Set(risks)).join('; ') || 'Full-slate split review').slice(0, 120);
  const anyOkStatus = validPages.some(p => p.scorecard.status === 'ok');
  const status: AnalystScorecard['status'] = picks.length > 0 || anyOkStatus ? 'ok' : 'no_play';

  const mergedScorecard: any = {
    seat,
    picks,
    ...(parlay ? { parlay } : {}),
    ...(typeof edge === 'number' ? { edge } : {}),
    key_risk: keyRisk,
    confidence: roundTo(confidence, 3),
    status
  };
  return {
    seat,
    scorecard: mergedScorecard as AnalystScorecard,
    repaired,
    coveredEventIds,
    toolEvidence
  };
}

export interface ClassicPageMergeResult {
  report: string;
  coveredEventIds: string[];
  toolEvidence: string;
  toolEvidenceItems: any[];
  marketToolRecords: any[];
  toolCallTrace: any[];
  finalPromptSent: string;
  rounds: number;
  toolCallsExecuted: string[];
}

function parsePageReport(raw: unknown): any | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function uniqueStrings(values: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function mergeClassicSeatPages(input: {
  results: any[];
  eventIdsByPage: string[][];
  prompts: string[];
  coveredEventIdsByPage?: string[][];
}): ClassicPageMergeResult {
  const { results, prompts, coveredEventIdsByPage } = input;
  const coveredEventIds = collectPageCoveredEventIds(results, coveredEventIdsByPage);
  const parsed = results.map(r => parsePageReport(r?.report));
  const objects = parsed.filter((p): p is Record<string, any> => Boolean(p));
  const toolEvidence = results
    .map(r => (typeof r?.toolEvidence === 'string' ? r.toolEvidence : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
  const toolEvidenceItems = results.flatMap(r => Array.isArray(r?.toolEvidenceItems) ? r.toolEvidenceItems : []);
  const marketToolRecords = results.flatMap(r => Array.isArray(r?.marketToolRecords) ? r.marketToolRecords : []);
  const toolCallTrace = results.flatMap(r => Array.isArray(r?.toolCallTrace) ? r.toolCallTrace : []);
  const toolCallsExecuted = uniqueStrings(results.flatMap(r => Array.isArray(r?.toolCallsExecuted) ? r.toolCallsExecuted : []));

  if (objects.length === 0) {
    const summary = results
      .map(r => String(r?.report || '').trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 2000);
    return {
      report: JSON.stringify({ insights: [], anomalies: [], summary: summary || 'Full-slate split analysis completed.' }),
      coveredEventIds,
      toolEvidence,
      toolEvidenceItems,
      marketToolRecords,
      toolCallTrace,
      finalPromptSent: prompts[0] || '',
      rounds: Math.max(1, ...results.map(r => Number(r?.rounds) || 1)),
      toolCallsExecuted
    };
  }

  const merged: Record<string, any> = {};
  const insights: unknown[] = [];
  const anomalies: unknown[] = [];
  const picks: unknown[] = [];
  const scorecards: unknown[] = [];
  const summaries: string[] = [];
  const analyses: string[] = [];
  for (const obj of objects) {
    if (Array.isArray(obj.insights)) insights.push(...obj.insights);
    if (Array.isArray(obj.anomalies)) anomalies.push(...obj.anomalies);
    if (Array.isArray(obj.picks)) picks.push(...obj.picks);
    if (Array.isArray(obj.scorecards)) scorecards.push(...obj.scorecards);
    if (typeof obj.summary === 'string' && obj.summary.trim()) summaries.push(obj.summary.trim());
    if (typeof obj.analysis === 'string' && obj.analysis.trim()) analyses.push(obj.analysis.trim());
    for (const [key, value] of Object.entries(obj)) {
      if (['insights', 'anomalies', 'picks', 'scorecards', 'summary', 'analysis'].includes(key)) continue;
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  merged.insights = uniqueStrings(insights);
  merged.anomalies = uniqueStrings(anomalies);
  if (picks.length > 0) {
    const seen = new Set<string>();
    merged.picks = picks.filter((pick: any) => {
      const key = pick && typeof pick === 'object'
        ? String(pick.row || pick.eventId || pick.event_id || pick.pick || pick.side || pick.selection || '').toUpperCase()
        : String(pick || '').toUpperCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (scorecards.length > 0) merged.scorecards = scorecards;
  merged.summary = (summaries.join(' | ') || 'Full-slate split analysis completed.').slice(0, 4000);
  if (analyses.length > 0) merged.analysis = analyses.join('\n\n').slice(0, 6000);

  return {
    report: JSON.stringify(merged),
    coveredEventIds,
    toolEvidence,
    toolEvidenceItems,
    marketToolRecords,
    toolCallTrace,
    finalPromptSent: prompts[0] || '',
    rounds: Math.max(1, ...results.map(r => Number(r?.rounds) || 1)),
    toolCallsExecuted
  };
}

// ============================================================================
// Full board context and merges (from fullBoardContext.ts)
// ============================================================================

export interface FullBoardLimits {
  provider: string;
  maxPromptChars: number;
  maxInputTokens?: number;
  tokensPerMinute?: number;
}

/** Provider char + token limits for every usable critic target in configured order. */
export function resolveCriticBoardLimitCandidates(critic: any): FullBoardLimits[] {
  const fallbacks = [
    ...(typeof critic?.getFallbacks === 'function'
      ? critic.getFallbacks()
      : Array.isArray(critic?.fallbacks)
        ? critic.fallbacks
        : []),
  ] as Array<{ provider: string; modelName?: string }>;
  return resolveCriticPromptLimitCandidates({
    provider: String(critic?.provider || ''),
    modelName: String(critic?.modelName || ''),
    fallbacks,
  }).map((info) => ({
    provider: info.provider,
    maxPromptChars: info.maxPromptChars,
    ...(info.maxInputTokens !== undefined ? { maxInputTokens: info.maxInputTokens } : {}),
  }));
}

/** Provider char + token limits for a critic seat's first usable failover target. */
export function resolveCriticBoardLimits(critic: any): FullBoardLimits {
  return resolveCriticBoardLimitCandidates(critic)[0]!;
}

/** Manager prompt limits derived from the target model capability profile. */
export function resolveManagerTargetBoardLimits(providerRaw: string, modelName?: string): FullBoardLimits {
  const provider = String(providerRaw || '').toLowerCase().trim() || 'default';
  const caps = getModelCapabilities(provider, modelName);
  return {
    provider,
    maxPromptChars: caps.managerPromptChars,
    ...(caps.managerInputTokens !== undefined ? { maxInputTokens: caps.managerInputTokens } : {}),
    ...((caps.effectiveTpm ?? caps.tokensPerMinute) !== undefined ? { tokensPerMinute: caps.effectiveTpm ?? caps.tokensPerMinute } : {}),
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
  preserveFullFields?: boolean;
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
    ...(opts.preserveFullFields !== undefined ? { preserveFullFields: opts.preserveFullFields } : {}),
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
 * Summary, analysis, and components come only from the chosen page so reasoning does
 * not describe picks from discarded pages.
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

// ============================================================================
// Manager page types and planning (from managerPageDispatch.ts)
// ============================================================================

export interface ManagerPageBoardSpec {
  index: number;
  total: number;
  eventIds: string[];
  headersText: string;
  dossierText: string;
  /** Page-local manager frame when the fixed frame is split across pages. */
  frameText?: string;
}

export interface ManagerPageComposeInput {
  headersText: string;
  dossierText: string;
  eventIds: string[];
  index: number;
  total: number;
  chunkIndex?: number;
  chunkTotal?: number;
  /** Page-local manager frame; prepended to the page prompt so every page is self-contained. */
  frameText?: string;
}

export type ManagerPageComposeFn = (page: ManagerPageComposeInput) => string;

/** Classifies a failure that must trigger page re-chunking for the next provider. */


/** Small, provider-neutral board page prompt: the fixed framing lives in the shared system block. */
export function composePagedManagerBoardPrompt(page: ManagerPageComposeInput): string {
  const chunkLabel = page.chunkTotal && page.chunkTotal > 1
    ? ` (Chunk ${(page.chunkIndex ?? 0) + 1}/${page.chunkTotal})`
    : '';
  const dossier = page.dossierText
    ? `\n\nUnified Matchup Dossier:\n${page.dossierText}`
    : '';
  const frame = page.frameText ? `${page.frameText}\n\n` : '';
  return `${frame}Full Slate Part ${page.index + 1}/${page.total}${chunkLabel}\n\nGame Slate:\n${page.headersText}${dossier}`;
}

function isPlaceholderProvider(provider: string): boolean {
  const p = String(provider || '').toLowerCase();
  return p === 'simulated' || p === 'mock' || p === 'custom-mock' || p.includes('mock') || p.includes('simulated');
}

/** Providers without a reliable system channel get the shared frame inlined; real providers get it as system. */
function providerNeedsInlineFrame(provider: string): boolean {
  return isPlaceholderProvider(provider);
}

/** True when the system itself fits the target's real char/token budget (no fixed page reserve). */
function systemFitsTarget(system: string, limit: FullBoardLimits): boolean {
  if (!system) return true;
  if (system.length > limit.maxPromptChars) return false;
  if (typeof limit.maxInputTokens === 'number' && limit.maxInputTokens > 0) {
    if (TokenEstimator.estimatePayloadTokens(system) > limit.maxInputTokens) return false;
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

function effectiveManagerLimits(
  target: { provider: string; modelName?: string },
  overrides?: { maxPromptChars?: number; maxInputTokens?: number }
): FullBoardLimits {
  const base = resolveManagerTargetBoardLimits(target.provider, target.modelName);
  const maxPromptChars = overrides?.maxPromptChars !== undefined
    ? Math.min(base.maxPromptChars, overrides.maxPromptChars)
    : base.maxPromptChars;
  let maxInputTokens = base.maxInputTokens;
  if (overrides?.maxInputTokens !== undefined) {
    maxInputTokens = maxInputTokens !== undefined
      ? Math.min(maxInputTokens, overrides.maxInputTokens)
      : overrides.maxInputTokens;
  }
  return {
    ...base,
    maxPromptChars,
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
  };
}

function managerSystemCandidateOrder(
  sharedFrame: string,
  baseSystemInstruction: string,
  limit: FullBoardLimits
): string[] {
  const full = [baseSystemInstruction, sharedFrame].filter(Boolean).join('\n\n');
  const compact = [COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION, sharedFrame].filter(Boolean).join('\n\n');
  const candidates = full === compact ? [full] : [full, compact];
  const fitting = candidates.filter(system => systemFitsTarget(system, limit));
  if (fitting.length === 2) {
    const fullRoom = systemBoardRoomTokens(fitting[0]!, limit);
    const compactRoom = systemBoardRoomTokens(fitting[1]!, limit);
    if (compactRoom > fullRoom && fullRoom < MIN_PAGED_MANAGER_BOARD_ROOM_TOKENS) {
      return [fitting[1]!, fitting[0]!];
    }
  }
  return fitting;
}

/**
 * Shares the fixed manager frame across pages. The full manager system is kept when it
 * fits the target and leaves enough room for page boards; tight providers (or a system
 * that nearly fills the provider cap) get the terse paged manager system plus the same frame.
 * The fit check uses the real budget (system length/tokens), never fixed page reserves.
 */
export function buildManagerSystemForTarget(
  target: { provider: string; modelName?: string },
  sharedFrame: string,
  baseSystemInstruction: string,
  overrides?: { maxPromptChars?: number; maxInputTokens?: number }
): { system: string; inlineFrame: boolean } | null {
  if (providerNeedsInlineFrame(target.provider)) {
    return { system: baseSystemInstruction || '', inlineFrame: true };
  }
  const limit = effectiveManagerLimits(target, overrides);
  const ordered = managerSystemCandidateOrder(sharedFrame, baseSystemInstruction, limit);
  if (ordered.length === 0) return null;
  const chosen = ordered[0]!;
  return { system: chosen, inlineFrame: false };
}

function splitHeadersIntoGroups(headers: GameHeader[], count: number): GameHeader[][] {
  const base = Math.floor(headers.length / count);
  const rem = headers.length % count;
  const groups: GameHeader[][] = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const size = base + (i < rem ? 1 : 0);
    if (size <= 0) return [];
    groups.push(headers.slice(cursor, cursor + size));
    cursor += size;
  }
  return cursor === headers.length ? groups : [];
}

/** Splits text into contiguous chunks at natural boundaries; the chunks join back to the original text. */
function splitTextIntoChunks(text: string, count: number): string[] {
  if (count <= 1) return [text];
  if (!text) return Array.from({ length: count }, () => '');
  const chunks: string[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const remainingChunks = count - i - 1;
    if (remainingChunks === 0) {
      chunks.push(text.slice(cursor));
      break;
    }
    const remainingChars = text.length - cursor;
    const ideal = cursor + Math.max(1, Math.ceil(remainingChars / (remainingChunks + 1)));
    const window = Math.max(1, Math.floor((remainingChars / (remainingChunks + 1)) * 0.25));
    let cut = -1;
    for (let d = 0; d <= window; d++) {
      for (const candidate of [ideal + d, ideal - d]) {
        if (candidate <= cursor || candidate >= text.length) continue;
        if (text.length - candidate < remainingChunks) continue;
        const ch = text[candidate - 1];
        if (ch === '\n' || ch === ' ' || ch === '.' || ch === ';') {
          cut = candidate;
          break;
        }
      }
      if (cut >= 0) break;
    }
    if (cut < 0) cut = ideal;
    cut = Math.min(Math.max(cursor + 1, cut), text.length - remainingChunks);
    chunks.push(text.slice(cursor, cut));
    cursor = cut;
  }
  return chunks;
}

export interface ManagerFullBoardPlanRequest {
  target: { provider: string; modelName?: string };
  headers: GameHeader[];
  entries?: UnifiedGameDossierEntry[];
  sharedFrame: string;
  baseSystemInstruction: string;
  maxPromptChars?: number;
  maxInputTokens?: number;
  maxPages?: number;
  maxGamesPerPage?: number;
  headerOptionsLimit?: number;
  toolSchemaChars?: number;
  dossierCharReserve?: number;
  composePrompt: ManagerPageComposeFn;
}

export interface ManagerFullBoardPlanResult {
  plan: FullSlatePlanResult;
  system: string;
  framed: boolean;
  inlineFrame: boolean;
}

/**
 * Plans manager pages for a full board. Tries the full/compact shared system first; if the
 * fixed frame leaves no room for even one board page, the frame is split at natural
 * boundaries across the same pages as the board so every game and every frame line still
 * reaches the manager across the pages (no trim, no drop).
 */
export function planManagerFullBoardPages(
  opts: ManagerFullBoardPlanRequest
): ManagerFullBoardPlanResult | null {
  const headers = (opts.headers || []).slice(0, MAX_SLATE_EVENTS);
  if (headers.length === 0) return null;
  const limit = effectiveManagerLimits(opts.target, {
    maxPromptChars: opts.maxPromptChars,
    maxInputTokens: opts.maxInputTokens,
  });
  const maxPages = Math.max(1, Math.min(opts.maxPages ?? MAX_SLATE_EVENTS, MAX_SLATE_EVENTS));
  const maxGamesPerPage = opts.maxGamesPerPage ?? 7;
  const planWithSystem = (system: string, framed = false) => planFullBoardPages({
    headers,
    entries: opts.entries,
    systemInstruction: system,
    maxPromptChars: limit.maxPromptChars,
    ...(limit.maxInputTokens !== undefined ? { maxInputTokens: limit.maxInputTokens } : {}),
    maxPages,
    maxGamesPerPage,
    preserveFullFields: true,
    headerOptionsLimit: opts.headerOptionsLimit ?? 0,
    toolSchemaChars: opts.toolSchemaChars ?? 2,
    ...(opts.dossierCharReserve !== undefined ? { dossierCharReserve: opts.dossierCharReserve } : {}),
    composePrompt: page => opts.composePrompt(page),
  });
  if (providerNeedsInlineFrame(opts.target.provider)) {
    const fullSystem = opts.baseSystemInstruction || '';
    const inlineCandidates = [fullSystem, COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION]
      .filter((value, index, all) => Boolean(value) && all.indexOf(value) === index);
    for (const system of inlineCandidates) {
      const single = planFullBoardPages({
        headers,
        entries: opts.entries,
        systemInstruction: system,
        maxPromptChars: limit.maxPromptChars,
        ...(limit.maxInputTokens !== undefined ? { maxInputTokens: limit.maxInputTokens } : {}),
        maxPages: 1,
        maxGamesPerPage: headers.length,
        preserveFullFields: true,
        headerOptionsLimit: opts.headerOptionsLimit ?? 0,
        toolSchemaChars: opts.toolSchemaChars ?? 2,
        ...(opts.dossierCharReserve !== undefined ? { dossierCharReserve: opts.dossierCharReserve } : {}),
        composePrompt: page => opts.composePrompt(page),
      });
      if (!single || single.plan.pages.length !== 1) continue;
      const pagePrompt = single.plan.pages[0]!.prompt;
      // Placeholder providers carry the frame inline in the prompt, so count it against the real budget.
      const totalChars = system.length + opts.sharedFrame.length + pagePrompt.length;
      const totalTokens = TokenEstimator.estimatePayloadTokens([system, opts.sharedFrame, pagePrompt].filter(Boolean).join('\n\n'));
      if (totalChars > limit.maxPromptChars) continue;
      if (typeof limit.maxInputTokens === 'number' && limit.maxInputTokens > 0 && totalTokens > limit.maxInputTokens) continue;
      return { plan: single.plan, system, framed: false, inlineFrame: true };
    }
    const planned = planWithSystem(fullSystem);
    if (!planned || planned.plan.pages.length === 0) return null;
    return { plan: planned.plan, system: fullSystem, framed: false, inlineFrame: true };
  }
  const systemCandidates = managerSystemCandidateOrder(opts.sharedFrame, opts.baseSystemInstruction, limit);
  // First try a single page with the full/compact shared system: paging should only split
  // the board when the real prompt size requires it, not just because maxGamesPerPage=7.
  for (const system of systemCandidates) {
    const single = planFullBoardPages({
      headers,
      entries: opts.entries,
      systemInstruction: system,
      maxPromptChars: limit.maxPromptChars,
      ...(limit.maxInputTokens !== undefined ? { maxInputTokens: limit.maxInputTokens } : {}),
      maxPages: 1,
      maxGamesPerPage: headers.length,
      preserveFullFields: true,
      headerOptionsLimit: opts.headerOptionsLimit ?? 0,
      toolSchemaChars: opts.toolSchemaChars ?? 2,
      ...(opts.dossierCharReserve !== undefined ? { dossierCharReserve: opts.dossierCharReserve } : {}),
      composePrompt: page => opts.composePrompt(page),
    });
    if (single && single.plan.pages.length === 1) {
      return { plan: single.plan, system, framed: false, inlineFrame: false };
    }
  }
  for (const system of systemCandidates) {
    const planned = planWithSystem(system);
    if (planned && planned.plan.pages.length > 0) {
      return { plan: planned.plan, system, framed: false, inlineFrame: false };
    }
  }
  // Frame-paging fallback: split the fixed frame across the same pages as the board so
  // the frame never eats the whole provider budget and no board game is dropped.
  if (!opts.sharedFrame || headers.length === 0) return null;
  const framedSystemCandidates = [
    opts.baseSystemInstruction || '',
    COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION,
  ].filter((value, index, all) => Boolean(value) && all.indexOf(value) === index)
    .filter(system => systemFitsTarget(system, limit));
  for (const framedSystem of framedSystemCandidates) {
    const basePlan = planWithSystem(framedSystem, true);
    if (!basePlan || basePlan.plan.pages.length === 0) continue;
    const startN = Math.max(1, basePlan.plan.pages.length);
    const maxN = Math.min(maxPages, headers.length);
    for (let n = startN; n <= maxN; n++) {
      const groups = splitHeadersIntoGroups(headers, n);
      if (groups.length !== n) continue;
      const chunks = splitTextIntoChunks(opts.sharedFrame, n);
      if (chunks.length !== n) continue;
      const pages = [];
      let allFit = true;
      for (let i = 0; i < n; i++) {
        const group = groups[i]!;
        const chunk = chunks[i]!;
        const composeForPage: ManagerPageComposeFn = page => opts.composePrompt({
          headersText: page.headersText,
          dossierText: page.dossierText,
          eventIds: page.eventIds,
          index: i,
          total: n,
          frameText: chunk,
        });
        const one = planFullBoardPages({
          headers: group,
          entries: opts.entries,
          systemInstruction: framedSystem,
          maxPromptChars: limit.maxPromptChars,
          ...(limit.maxInputTokens !== undefined ? { maxInputTokens: limit.maxInputTokens } : {}),
          maxPages: 1,
          maxGamesPerPage: group.length,
          preserveFullFields: true,
          headerOptionsLimit: opts.headerOptionsLimit ?? 0,
          toolSchemaChars: opts.toolSchemaChars ?? 2,
          ...(opts.dossierCharReserve !== undefined ? { dossierCharReserve: opts.dossierCharReserve } : {}),
          composePrompt: composeForPage,
        });
        if (!one || one.plan.pages.length !== 1 || one.plan.pages[0]!.eventIds.length !== group.length) {
          allFit = false;
          break;
        }
        pages.push({ ...one.plan.pages[0]!, index: i, total: n, frameText: chunk });
      }
      if (!allFit) continue;
      const eventIds = pages.flatMap(page => page.eventIds);
      const expectedIds = headers.map(header => header.eventId);
      if (eventIds.length !== expectedIds.length || eventIds.some((id, index) => id !== expectedIds[index])) continue;
      const plan: FullSlatePlanResult = {
        pages,
        fullHeadersText: basePlan.plan.fullHeadersText,
        allEventIds: expectedIds,
        coveredEventIds: Array.from(new Set(pages.flatMap(page => page.coveredEventIds))),
        gapEventIds: Array.from(new Set(pages.flatMap(page => page.gapEventIds))),
        fundamentalsGapEventIds: Array.from(new Set(pages.flatMap(page => page.fundamentalsGapEventIds))),
        marketGapEventIds: Array.from(new Set(pages.flatMap(page => page.marketGapEventIds))),
        dataGaps: pages.flatMap(page => page.dataGaps),
      };
      return { plan, system: framedSystem, framed: true, inlineFrame: false };
    }
  }
  return null;
}

// ============================================================================
// Critic fit and manager fallback fit (from agent.ts)
// ============================================================================

export interface CriticPromptLimitInfo {
    provider: string;
    modelName?: string;
    maxPromptChars: number;
    maxInputTokens?: number;
    tight: boolean;
}

/** Provider char + token limits that a critic payload must fit before it is sent. */
export function getCriticPromptLimitInfo(provider: string, modelName?: string): CriticPromptLimitInfo {
    const providerNorm = String(provider || '').toLowerCase().trim();
    const bounds = getSeatFitBounds(providerNorm, modelName, 'critic');
    const caps = getModelCapabilities(providerNorm, modelName);
    const tokenCap = bounds.maxInputTokens;
    return {
        provider: providerNorm,
        ...(modelName ? { modelName } : {}),
        maxPromptChars: bounds.maxPromptChars,
        ...(tokenCap !== undefined ? { maxInputTokens: tokenCap } : {}),
        tight: bounds.maxPromptChars <= 8000 || (tokenCap !== undefined && tokenCap <= 2000) || caps.maxPromptChars <= 8000
    };
}

/**
 * Resolve every usable critic target in configured order with its prompt limits.
 * Callers use this to pick a provider budget that can fit the full-board frame,
 * instead of planning against a tight backup that is later skipped as unfit.
 */
export function resolveCriticPromptLimitCandidates(params: {
    provider: string;
    modelName?: string;
    fallbacks?: Array<{ provider: string; modelName?: string }>;
}): CriticPromptLimitInfo[] {
    const primaryProvider = String(params.provider || '').toLowerCase().trim();
    const chain: Array<{ provider: string; modelName?: string }> = [
        { provider: primaryProvider, modelName: params.modelName },
        ...(Array.isArray(params.fallbacks) ? params.fallbacks : [])
    ];
    const out: CriticPromptLimitInfo[] = [];
    const seen = new Set<string>();
    for (const target of chain) {
        const provider = String(target?.provider || '').toLowerCase().trim();
        if (!provider) continue;
        const modelName = target.modelName || (provider === primaryProvider ? params.modelName : '') || DEFAULT_PROVIDER_MODELS[provider] || '';
        const key = `${provider}::${String(modelName || '').toLowerCase()}`;
        if (seen.has(key)) continue;
        if (modelName && isModelDead(provider, modelName)) continue;
        if (globalProviderLimiter.getSkipReason(provider, modelName || undefined)) continue;
        seen.add(key);
        out.push(getCriticPromptLimitInfo(provider, modelName || undefined));
    }
    if (out.length === 0) return [getCriticPromptLimitInfo(primaryProvider, params.modelName)];
    return out;
}

/**
 * Resolve the critic limits for the first usable target in the configured chain.
 * A circuit-open primary is skipped, so the fallback that will actually be called
 * (for example Groq) supplies the prompt budget and compact verdict instruction.
 */
export function resolveCriticPromptLimitInfo(params: {
    provider: string;
    modelName?: string;
    fallbacks?: Array<{ provider: string; modelName?: string }>;
}): CriticPromptLimitInfo {
    return resolveCriticPromptLimitCandidates(params)[0]!;
}

/**
 * Critic prompts are long (slate context + reports). Check the provider's real seat
 * budget (char cap + input token cap) before trying it, so failover skips providers
 * like Groq that cannot accept the prompt instead of burning a call or truncating.
 */
export function criticPromptFitsProvider(provider: string, prompt: string, systemInstruction?: string, modelName?: string): boolean {
    const providerNorm = String(provider || '').toLowerCase().trim();
    return seatContentFits(systemInstruction || '', prompt, getSeatFitBounds(providerNorm, modelName, 'critic'));
}

export interface CriticPromptFitResult {
    prompt: string;
    compacted: boolean;
    fits: boolean;
    chars: number;
    estimatedTokens: number;
}

const CRITIC_COMPACT_MARKER = '…[critic prompt compacted for provider budget]…';

type CriticPromptChunkKind = 'contract' | 'task' | 'picks' | 'verdictTask' | 'slate' | 'dossier' | 'evidence' | 'other';

function classifyCriticPromptChunk(chunk: string): CriticPromptChunkKind {
    const head = chunk.trimStart();
    if (/^(?:OUTPUT FORMAT|OUTPUT CONTRACT|CRITIC VERDICT OUTPUT FORMAT|Audit each enumerated row|Respond with|Return (?:only )?JSON\b)/i.test(head)) return 'contract';
    if (/^Critic task\b[^\n]*\b(?:exact )?cited rows/i.test(head)) return 'verdictTask';
    if (/^(?:Task:|<user_task>)/i.test(head)) return 'task';
    if (/^(?:Proposed Picks|Specialist seat readings)/i.test(head)) return 'picks';
    if (/^(?:Game Slate:|Full Board \(all games\b)/i.test(head)) return 'slate';
    if (/^(?:Curated Matchup Dossier:|Unified Matchup Dossier|=== GAME DOSSIER:)/i.test(head)) return 'dossier';
    if (/^(?:Existing Run Tool Evidence|Injury evidence:|Tool results:|Known gaps|\[Deterministic Pre-Check Flags\]|Specialist Coverage|Caller scorecards?)/i.test(head)) return 'evidence';
    return 'other';
}

function trimCriticTextAtBoundary(text: string, maxChars: number): string {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    if (maxChars <= 1) return text.slice(0, maxChars);
    const slice = text.slice(0, maxChars - 1);
    const breakAt = Math.max(
        slice.lastIndexOf('\n'),
        slice.lastIndexOf(' | '),
        slice.lastIndexOf('; '),
        slice.lastIndexOf('. '),
        slice.lastIndexOf(' ')
    );
    const base = breakAt > Math.floor(maxChars * 0.55) ? slice.slice(0, breakAt) : slice;
    return `${base.trimEnd()}…`;
}

function compactCriticTaskChunk(chunk: string, maxChars: number): string {
    if (chunk.length <= maxChars) return chunk;
    const open = chunk.indexOf('<user_task>');
    const close = chunk.indexOf('</user_task>');
    if (open >= 0 && close > open) {
        const before = chunk.slice(0, open + '<user_task>'.length);
        const body = chunk.slice(open + '<user_task>'.length, close).trim();
        const after = chunk.slice(close);
        const bodyRoom = Math.max(60, maxChars - before.length - after.length - 4);
        return `${before}\n${trimCriticTextAtBoundary(body, bodyRoom)}\n${after}`;
    }
    return trimCriticTextAtBoundary(chunk, maxChars);
}

function compactCriticPicksChunk(chunk: string, citedIds: string[], maxChars: number): string {
    const lines = chunk.split('\n');
    const compacted = lines.map(line => {
        if (!line.trim()) return line;
        const segments = line.split(/\s*\|\s*/);
        const cleaned = segments.map(segment => {
            const withoutReason = segment.replace(/\s+[—–]\s+.*$/, '').replace(/\s+--\s+.*$/, '').trim();
            return withoutReason;
        });
        let merged = cleaned.join(' | ');
        if (merged.length > 220) {
            const missingIds = citedIds.filter(id => new RegExp(`\\b${id}\\b`, 'i').test(line) && !new RegExp(`\\b${id}\\b`, 'i').test(merged));
            merged = trimCriticTextAtBoundary(merged, 220);
            if (missingIds.length > 0) merged += ` [${missingIds.join(', ')}]`;
        }
        return merged;
    });
    const text = compacted.join('\n');
    return trimCriticTextAtBoundary(text, maxChars);
}

function compactCriticSlateChunk(chunk: string, citedIds: string[], citedEventIds: string[], maxChars: number): string {
    const header = chunk.startsWith('Game Slate:') ? 'Game Slate:' : '';
    const body = header ? chunk.slice(header.length).replace(/^\n+/, '') : chunk;
    const lines = body.split('\n').filter(Boolean);
    const formatLine = (line: string, extraOptionCount: number): string => {
        const markerIndex = line.search(/\s*\|\s*(?:options:|rows=)/i);
        const prefix = markerIndex >= 0 ? line.slice(0, markerIndex) : line;
        const optionsPart = markerIndex >= 0
            ? line.slice(markerIndex).replace(/^\s*\|\s*(?:options:|rows=)\s*/i, '')
            : '';
        if (!optionsPart) return prefix;
        const optionSegments = optionsPart
            .split(/\s*(?:,|;)\s*(?=R\d+)/i)
            .map(s => s.trim())
            .filter(Boolean);
        const citedOptions = optionSegments.filter(seg => {
            const idMatch = seg.match(/\bR\d+\b/i);
            return Boolean(idMatch && citedIds.includes(idMatch[0].toUpperCase()));
        });
        const extraOptions = optionSegments
            .filter(seg => !citedOptions.includes(seg))
            .slice(0, extraOptionCount);
        const keepOptions = citedOptions.length > 0 ? [...citedOptions, ...extraOptions] : optionSegments.slice(0, Math.max(1, extraOptionCount));
        return keepOptions.length > 0 ? `${prefix} | options: ${keepOptions.join(', ')}` : prefix;
    };
    const ordered = [
        ...lines.filter(line => citedEventIds.some(id => line.includes(id))),
        ...lines.filter(line => !citedEventIds.some(id => line.includes(id)))
    ];
    let compacted = ordered.map(line => formatLine(line, 2));
    const buildText = () => `${header ? `${header}\n` : ''}${compacted.join('\n')}`;
    let text = buildText();
    if (text.length > maxChars) {
        compacted = ordered.map(line => formatLine(line, 0));
        text = buildText();
    }
    if (text.length > maxChars) {
        // Keep whole lines only; never cut an event_id / cited R# line mid-option.
        const kept: string[] = [];
        let used = header ? header.length + 1 : 0;
        for (const line of compacted) {
            if (used + line.length + 1 > maxChars) break;
            kept.push(line);
            used += line.length + 1;
        }
        text = `${header ? `${header}\n` : ''}${kept.join('\n')}`;
        if (text.length > maxChars) {
            const roomForFirst = Math.max(0, maxChars - (header ? header.length + 1 : 0));
            text = `${header ? `${header}\n` : ''}${trimCriticTextAtBoundary(compacted[0] || '', roomForFirst)}`;
        }
    }
    return text;
}

function compactCriticDossierChunk(chunk: string, citedIds: string[], maxChars: number): string {
    if (chunk.length <= maxChars) return chunk;
    const lines = chunk.split('\n').map(line => line.trim()).filter(Boolean);
    const header = lines.find(line => /^=== GAME DOSSIER:/i.test(line)) || lines[0] || '';
    const fields = new Map<string, string>();
    let currentField = '';
    for (const line of lines) {
        const fieldMatch = line.match(/^(Rows|Fundamentals|Injuries|Market|Gaps):\s*(.*)$/i);
        if (fieldMatch) {
            currentField = fieldMatch[1]!.toLowerCase();
            fields.set(currentField, `${fieldMatch[1]}: ${fieldMatch[2] || ''}`.trim());
        } else if (currentField && !/^=== GAME DOSSIER:/i.test(line)) {
            fields.set(currentField, `${fields.get(currentField) || ''} ${line}`.trim());
        }
    }
    const rowsLine = fields.get('rows') || '';
    const injuriesRaw = fields.get('injuries') || '';
    const marketRaw = fields.get('market') || '';
    const fundamentalsRaw = fields.get('fundamentals') || '';
    const gapsRaw = fields.get('gaps') || '';

    const compactRows = (cap: number): string => {
        if (!rowsLine || cap <= 7) return '';
        const prefix = 'Rows:';
        const body = rowsLine.slice(prefix.length).trim();
        if (rowsLine.length <= cap) return rowsLine;
        const rowParts = body.split(/\s*\|\s*/).map(part => part.trim()).filter(Boolean);
        const citedRows = rowParts.filter(part => {
            const idMatch = part.match(/\bR\d+\b/i);
            return Boolean(idMatch && citedIds.includes(idMatch[0].toUpperCase()));
        });
        const citedCompact = citedRows.length > 0 ? `${prefix} ${citedRows.join('|')}` : '';
        if (citedCompact && citedCompact.length <= cap) return citedCompact;
        if (rowsLine.length <= cap) return rowsLine;
        return trimCriticTextAtBoundary(`${prefix} ${body.replace(/\s*\|\s*/g, '|')}`, cap);
    };
    const compactInjuries = (_cap: number): string => {
        const body = injuriesRaw.replace(/^Injuries:\s*/i, '').trim();
        const normalized = normalizeInjurySummary(
            body,
            'missing_injury_data: dossier has no usable injury line'
        );
        if (normalized.state !== 'available') {
            return `Injuries: ${normalized.text}`;
        }
        // Keep the full injury payload when it is present; never trim or drop it.
        return /^Injuries:/i.test(injuriesRaw) ? injuriesRaw : `Injuries: ${injuriesRaw}`;
    };
    const compactMarket = (cap: number): string => {
        if (!marketRaw || cap <= 10) return '';
        if (marketRaw.length <= cap) return marketRaw;
        const body = marketRaw.replace(/^Market:\s*/i, '').trim();
        const asOfMatch = body.match(/\bAs of:\s*([^\n]+?)(?=\s+(?:Steam:|Divergence:|Gaps:)|$)/i);
        const asOfText = asOfMatch?.[1] ? `As of: ${asOfMatch[1].trim()}` : '';
        const steam = /Steam:\s*([^\n]+)/i.exec(body)?.[1]?.trim();
        const divergence = /Divergence:\s*([^|\n]+)/i.exec(body)?.[1]?.trim();
        const steamSegment = steam
            ? steam.split(/\s*\|\s*/)[0]?.replace(/\s*(?:AGAINST|Divergence|As of):.*$/i, '').trim()
            : '';
        const divText = divergence
            ? `Divergence: ${divergence.replace(/\s+As of:.*$/i, '').trim()}`
            : '';
        const cutAt = body.search(/\b(?:Steam:|Divergence:|As of:)/i);
        const priceRaw = (cutAt >= 0 ? body.slice(0, cutAt) : body).trim();
        const priceText = priceRaw
            .replace(/\b(?:home|away)\s+/gi, '')
            .replace(/\s*->\s*/g, '->')
            .replace(/\s+/g, ' ')
            .trim();
        // Keep the row price/line source first; Steam/Divergence/As-of only if room.
        let focused = priceText ? `Market: ${priceText}` : '';
        if (!focused) {
            const fallbackParts = [
                steamSegment ? `Steam: ${steamSegment}` : '',
                divText
            ].filter(Boolean);
            focused = fallbackParts.length > 0 ? `Market: ${fallbackParts.join(' | ')}` : marketRaw;
        }
        for (const extra of [asOfText, steamSegment ? `Steam: ${steamSegment}` : '', divText]) {
            if (!extra) continue;
            if (focused.length + 1 + extra.length <= cap) {
                focused += ` | ${extra}`;
            }
        }
        return trimCriticTextAtBoundary(focused, cap);
    };
    const compactFundamentals = (cap: number): string => {
        if (!fundamentalsRaw || cap <= 15) return '';
        return trimCriticTextAtBoundary(fundamentalsRaw, cap);
    };
    const compactGaps = (cap: number): string => {
        if (!gapsRaw || cap <= 8) return '';
        return trimCriticTextAtBoundary(gapsRaw, cap);
    };

    // Priority: header + Rows + Health Balance + Market signals. Fundamentals and gaps
    // take only leftover room so steam/divergence and cited rows survive tight caps.
    const mandatoryBase = header;
    const remaining = maxChars - mandatoryBase.length - 1;
    if (remaining <= 30) return trimCriticTextAtBoundary(header, maxChars);
    let rowsCap = Math.min(260, Math.max(60, Math.floor(remaining * 0.46)));
    let injuriesCap = Math.min(150, Math.max(40, Math.floor(remaining * 0.22)));
    let marketCap = Math.min(160, Math.max(40, Math.floor(remaining * 0.24)));
    const build = (): string => {
        const parts = [
            header,
            compactRows(rowsCap),
            compactInjuries(injuriesCap),
            compactMarket(marketCap),
            compactFundamentals(leftoverFor(['header', 'rows', 'inj', 'mkt'], 80)),
            compactGaps(leftoverFor(['header', 'rows', 'inj', 'mkt', 'fund'], 50))
        ].filter(Boolean);
        return parts.join('\n');
    };
    const leftoverFor = (keys: string[], maxFund: number): number => {
        const used = header.length
            + (keys.includes('rows') && rowsLine ? compactRows(rowsCap).length + 1 : 0)
            + (keys.includes('inj') && injuriesRaw ? compactInjuries(injuriesCap).length + 1 : 0)
            + (keys.includes('mkt') && marketRaw ? compactMarket(marketCap).length + 1 : 0)
            + (keys.includes('fund') && fundamentalsRaw ? Math.min(maxFund, fundamentalsRaw.length) + 1 : 0);
        return Math.max(0, Math.min(maxFund, maxChars - used));
    };
    let text = build();
    if (text.length > maxChars) {
        // Shrink the least important fields first, then rows/market if truly needed.
        while (text.length > maxChars && rowsCap > 50) {
            rowsCap = Math.max(50, rowsCap - 24);
            injuriesCap = Math.max(36, injuriesCap - 10);
            marketCap = Math.max(36, marketCap - 10);
            text = build();
        }
    }
    return text.length <= maxChars ? text : trimCriticTextAtBoundary(text, maxChars);
}

function buildStructuredCriticCompaction(prompt: string, targetChars: number): string | null {
    const chunks = prompt.split(/\n\n+/).filter(chunk => chunk.trim().length > 0);
    if (chunks.length === 0) return '';
    const classified = chunks.map((text, index) => ({ text, index, kind: classifyCriticPromptChunk(text) }));
    const hasStructuredSections = classified.some(item => item.kind !== 'other');
    if (!hasStructuredSections) return null;

    const picksText = classified.filter(item => item.kind === 'picks').map(item => item.text).join('\n');
    const citedIds = Array.from(new Set((picksText.match(/\bR\d+\b/gi) || []).map(id => id.toUpperCase())));
    const citedIdSet = new Set(citedIds);
    const citedEventIdSet = new Set<string>();
    const eventIdRegex = /\b(?:nba|nfl|nhl|mlb|college-[a-z]+|[a-z][a-z0-9_]*?)-\d+\b/gi;
    for (const item of classified) {
        if (item.kind === 'picks') {
            for (const match of item.text.matchAll(eventIdRegex)) citedEventIdSet.add(match[0]);
        } else if (item.kind === 'dossier') {
            const head = /=== GAME DOSSIER:\s*([^\s=]+)\s*===/i.exec(item.text);
            const containsCitedRow = citedIds.some(id => new RegExp(`\\b${id}\\b`, 'i').test(item.text));
            if (head && (citedIds.length === 0 || containsCitedRow)) citedEventIdSet.add(head[1]!);
        } else if (item.kind === 'slate') {
            for (const line of item.text.split('\n')) {
                const rowIds = line.match(/\bR\d+\b/gi) || [];
                if (rowIds.some(id => citedIdSet.has(id.toUpperCase()))) {
                    const eventMatch = /event_id=([^\s|]+)/.exec(line);
                    if (eventMatch) citedEventIdSet.add(eventMatch[1]!);
                }
            }
        }
    }
    const citedEventIds = Array.from(citedEventIdSet);
    const marker = CRITIC_COMPACT_MARKER;
    const usable = Math.max(240, targetChars - marker.length - 2);

    const contractChunks = classified.filter(item => item.kind === 'contract');
    const verdictTaskChunks = classified.filter(item => item.kind === 'verdictTask');
    const taskChunks = classified.filter(item => item.kind === 'task');
    const picksChunks = classified.filter(item => item.kind === 'picks');
    const slateChunks = classified.filter(item => item.kind === 'slate');
    const dossierChunks = classified.filter(item => item.kind === 'dossier');
    const evidenceChunks = classified.filter(item => item.kind === 'evidence' || item.kind === 'other');

    const contractText = contractChunks.length > 0
        ? contractChunks.map(item => item.text).join('\n\n')
        : '';
    // Enumerated critic task is mandatory: keep every row and its exact order verbatim.
    const verdictTaskText = verdictTaskChunks.length > 0
        ? verdictTaskChunks.map(item => item.text).join('\n\n')
        : '';
    const taskBudget = Math.min(420, Math.max(140, Math.floor(usable * 0.12)));
    const taskText = taskChunks.length > 0
        ? taskChunks.map(item => compactCriticTaskChunk(item.text, taskBudget)).join('\n\n')
        : '';
    const picksBudget = Math.min(1100, Math.max(180, Math.floor(usable * 0.32)));
    let picksCompacted = picksChunks.length > 0
        ? picksChunks.map(item => compactCriticPicksChunk(item.text, citedIds, picksBudget)).join('\n\n')
        : '';
    if (picksCompacted.length > picksBudget) picksCompacted = trimCriticTextAtBoundary(picksCompacted, picksBudget);

    let remaining = usable - contractText.length - verdictTaskText.length - taskText.length - picksCompacted.length - 8;
    if (remaining < 120) {
        // Protect the verdict contract/enumerated task and picks first; task keeps its rules.
        const pickRoom = Math.max(80, usable - contractText.length - verdictTaskText.length - taskText.length - 8);
        picksCompacted = trimCriticTextAtBoundary(picksCompacted, pickRoom);
        remaining = Math.max(0, usable - contractText.length - verdictTaskText.length - taskText.length - picksCompacted.length - 8);
    }

    const hasSlate = slateChunks.length > 0;
    const hasDossier = dossierChunks.length > 0;
    const hasEvidence = evidenceChunks.length > 0;
    const slateWeight = hasSlate ? 0.34 : 0;
    const dossierWeight = hasDossier ? 0.46 : 0;
    const evidenceWeight = hasEvidence ? 0.2 : 0;
    const sectionWeight = slateWeight + dossierWeight + evidenceWeight || 1;
    const slateBudget = hasSlate ? Math.floor(remaining * (slateWeight / sectionWeight)) : 0;
    const dossierBudget = hasDossier ? Math.floor(remaining * (dossierWeight / sectionWeight)) : 0;
    const evidenceBudget = hasEvidence ? Math.max(0, remaining - slateBudget - dossierBudget) : 0;

    let slateText = '';
    if (hasSlate && slateBudget >= 40) {
        slateText = slateChunks
            .map(item => compactCriticSlateChunk(item.text, citedIds, citedEventIds, slateBudget))
            .join('\n\n');
        slateText = trimCriticTextAtBoundary(slateText, slateBudget);
    }

    let dossierText = '';
    if (hasDossier && dossierBudget >= 80) {
        const hasCuratedHeader = dossierChunks.some(item => item.text.startsWith('Curated Matchup Dossier:'));
        const dossierHeader = hasCuratedHeader ? 'Curated Matchup Dossier:' : '';
        const blocks: string[] = [];
        for (const item of dossierChunks) {
            let text = item.text;
            if (text.startsWith('Curated Matchup Dossier:')) {
                text = text.slice('Curated Matchup Dossier:'.length).replace(/^\s+/, '');
            }
            if (text.trim()) blocks.push(text);
        }
        const headerCost = dossierHeader ? dossierHeader.length + 2 : 0;
        // Cited-event dossiers first, then the rest; share the budget across blocks
        // instead of only ever showing the first four games on a 37-game slate.
        const isCitedBlock = (block: string): boolean =>
            citedIds.some(id => new RegExp(`\b${id}\b`, 'i').test(block));
        const orderedBlocks = [
            ...blocks.filter(isCitedBlock),
            ...blocks.filter(block => !isCitedBlock(block))
        ];
        const perBlock = Math.max(120, Math.floor((dossierBudget - headerCost) / Math.max(1, Math.min(orderedBlocks.length, 8))));
        const kept: string[] = [];
        let used = headerCost;
        for (const block of orderedBlocks) {
            if (used >= dossierBudget) break;
            const room = Math.min(perBlock, dossierBudget - used);
            if (room < 100) break;
            const compactedBlock = compactCriticDossierChunk(block, citedIds, room);
            if (!compactedBlock) break;
            kept.push(compactedBlock);
            used += compactedBlock.length + 2;
        }
        dossierText = `${dossierHeader ? `${dossierHeader}\n` : ''}${kept.join('\n\n')}`;
        dossierText = trimCriticTextAtBoundary(dossierText, dossierBudget);
    }

    let evidenceText = '';
    if (hasEvidence && evidenceBudget >= 40) {
        const combined = evidenceChunks.map(item => item.text).join('\n\n');
        evidenceText = trimCriticTextAtBoundary(combined, evidenceBudget);
    }

    const mandatory = [contractText, verdictTaskText].filter(Boolean).join('\n\n');
    // Never trim the enumerated rows or the verdict output format to fit a budget.
    if (mandatory.length >= targetChars - 40) return mandatory;
    const parts = [
        marker,
        contractText,
        verdictTaskText,
        taskText,
        picksCompacted,
        slateText,
        dossierText,
        evidenceText
    ].filter(Boolean);
    const assembled = parts.join('\n\n');
    return trimCriticTextAtBoundary(assembled, targetChars);
}

function legacyCompactCriticPrompt(prompt: string, targetChars: number): string {
    const marker = `\n${CRITIC_COMPACT_MARKER}\n`;
    const keepBase = Math.max(120, targetChars - marker.length);
    if (prompt.length <= keepBase + marker.length) return prompt;
    const build = (keep: number): string => {
        const headLen = Math.max(60, Math.ceil(keep * 0.65));
        const tailLen = Math.max(0, keep - headLen);
        return prompt.slice(0, headLen) + marker + (tailLen > 0 ? prompt.slice(-tailLen) : '');
    };
    let keep = Math.max(100, keepBase);
    let out = build(keep);
    let guard = 0;
    while (out.length > targetChars && keep > 140 && guard < 10) {
        keep = Math.max(140, Math.floor(keep * 0.85));
        out = build(keep);
        guard++;
    }
    return out;
}

/**
 * Fit a critic prompt to the provider's char + input token caps. Structure-aware:
 * keeps the verdict/output contract, task, proposed picks, slate, scoped dossier,
 * and evidence while trimming prose and non-cited rows first. Falls back to
 * head+tail compaction only for unstructured prompts.
 */
export function fitCriticPromptToProvider(
    provider: string,
    prompt: string,
    systemInstruction?: string,
    modelName?: string
): CriticPromptFitResult {
    const providerNorm = String(provider || '').toLowerCase().trim();
    const budget = getSeatFitBounds(providerNorm, modelName, 'critic');
    const tokenCap = budget.maxInputTokens;
    const sysLen = systemInstruction?.length || 0;
    const fitsAt = (candidate: string): boolean => criticPromptFitsProvider(providerNorm, candidate, systemInstruction, modelName);
    const estimateFor = (candidate: string): number => estimateTokens(systemInstruction ? `${systemInstruction}\n${candidate}` : candidate);
    if (fitsAt(prompt)) {
        return { prompt, compacted: false, fits: true, chars: sysLen + prompt.length, estimatedTokens: estimateFor(prompt) };
    }

    const charBudget = Math.max(180, budget.maxPromptChars - sysLen);
    let targetChars = charBudget;
    if (tokenCap !== undefined) {
        const tokenCharHint = Math.max(500, Math.floor(Math.max(0, tokenCap - estimateTokens(systemInstruction || '')) * 3.1));
        targetChars = Math.min(targetChars, tokenCharHint);
    }
    let candidate = '';
    let guard = 0;
    while (guard < 14) {
        const structured = buildStructuredCriticCompaction(prompt, targetChars);
        const legacy = structured === null ? legacyCompactCriticPrompt(prompt, targetChars) : null;
        candidate = structured !== null ? structured : (legacy || '');
        if (candidate && fitsAt(candidate)) {
            return {
                prompt: candidate,
                compacted: candidate !== prompt,
                fits: true,
                chars: sysLen + candidate.length,
                estimatedTokens: estimateFor(candidate)
            };
        }
        const overChars = Math.max(1, sysLen + candidate.length - budget.maxPromptChars);
        const overTokens = tokenCap !== undefined ? Math.max(0, estimateFor(candidate) - tokenCap) : 0;
        if (targetChars <= 240) break;
        const currentChars = Math.max(1, sysLen + candidate.length);
        const currentTokens = Math.max(1, estimateFor(candidate));
        const charPerToken = currentChars / currentTokens;
        const tokenShrink = overTokens > 0 ? Math.ceil(overTokens * charPerToken) + 16 : 0;
        const ratioShrink = Math.ceil(targetChars * (overTokens > 0 ? 0.06 : 0.1));
        const shrink = Math.max(overChars + 20, tokenShrink, ratioShrink, 30);
        targetChars = Math.max(220, targetChars - shrink);
        guard++;
    }
    return {
        prompt: candidate || prompt,
        compacted: Boolean(candidate) && candidate !== prompt,
        fits: candidate ? fitsAt(candidate) : false,
        chars: sysLen + (candidate || prompt).length,
        estimatedTokens: estimateFor(candidate || prompt)
    };
}

/**
 * Compact a critic prompt to fit a single provider budget when no later failover
 * target can accept the raw prompt. Returns the fitted prompt (or the best trimmed
 * candidate; callers still check criticPromptFitsProvider before sending).
 */
export function compactCriticPromptForProvider(provider: string, prompt: string, systemInstruction?: string): string {
    return fitCriticPromptToProvider(provider, prompt, systemInstruction).prompt;
}

/** L39b: return the compact verdict system instruction for a full verdict critic system. */
export function getCompactCriticSystemInstruction(systemInstruction?: string): string | null {
    const sys = String(systemInstruction || '');
    const trimmed = sys.trim();
    if (!trimmed) return null;
    if (trimmed === COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION.trim()) return null;
    if (trimmed.includes(COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION.trim())) return null;
    if (trimmed === COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION.trim()) return null;
    if (trimmed.includes(COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION.trim())) return null;
    // Enumerated verdict critics (one verdict per cited row in order) must never be
    // swapped to the legacy free-pick scorecard system during budget compaction.
    if (/CRITIC VERDICT OUTPUT FORMAT/i.test(trimmed)) return null;
    if (/verdicts?\b/i.test(trimmed) && /one verdict per enumerated row|exact cited row|enumerated rows?/i.test(trimmed)) return null;
    // L39c: scorecard-mode critic systems (stage-1 and stage-2) can swap to the
    // compact scorecard critic system when a fallback provider's budget is tight.
    if (/^You are the Swarm (?:Risk Critic in scorecard mode|Scorecard Critic)\./i.test(trimmed)) {
        const feedbackMatch = trimmed.match(/(=== SEAT FEEDBACK FOR [\s\S]*)$/);
        return feedbackMatch && feedbackMatch[1]
            ? `${COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION}\n\n${feedbackMatch[1].trim()}`
            : COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION;
    }
    const fullVerdict = CRITIC_VERDICT_SYSTEM_INSTRUCTION.trim();
    const isFullVerdictSystem =
        trimmed === fullVerdict ||
        /^Swarm Risk Critic:\s*audit proposed picks for risk\/rule compliance/i.test(trimmed);
    if (!isFullVerdictSystem) return null;
    let suffix = '';
    if (trimmed.startsWith(fullVerdict)) {
        suffix = trimmed.slice(fullVerdict.length).trim();
    } else {
        const feedbackMatch = trimmed.match(/(=== SEAT FEEDBACK FOR [\s\S]*)$/);
        if (feedbackMatch && feedbackMatch[1]) suffix = feedbackMatch[1].trim();
    }
    return suffix
        ? `${COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION}\n\n${suffix}`
        : COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION;
}

export interface CriticPayloadFitResult extends CriticPromptFitResult {
    systemInstruction?: string;
    systemSwapped: boolean;
}

/**
 * L39b: fit prompt and system instruction together per target provider. When a
 * tighter provider cannot take the full verdict critic system, swap in the compact
 * verdict system and refit the prompt against it before considering a skip.
 */
export function fitCriticPayloadToProvider(
    provider: string,
    prompt: string,
    systemInstruction?: string,
    modelName?: string
): CriticPayloadFitResult {
    const providerNorm = String(provider || '').toLowerCase().trim();
    const sysLen = systemInstruction?.length || 0;
    const estimateFor = (candidatePrompt: string, candidateSystem?: string) =>
        estimateTokens(candidateSystem ? `${candidateSystem}\n${candidatePrompt}` : candidatePrompt);
    if (criticPromptFitsProvider(providerNorm, prompt, systemInstruction, modelName)) {
        return {
            prompt,
            compacted: false,
            fits: true,
            chars: sysLen + prompt.length,
            estimatedTokens: estimateFor(prompt, systemInstruction),
            systemInstruction,
            systemSwapped: false
        };
    }
    const compactSystem = getCompactCriticSystemInstruction(systemInstruction);
    if (compactSystem) {
        const compactFit = fitCriticPromptToProvider(providerNorm, prompt, compactSystem, modelName);
        if (compactFit.fits) {
            return {
                ...compactFit,
                systemInstruction: compactSystem,
                systemSwapped: true
            };
        }
    }
    const fit = fitCriticPromptToProvider(providerNorm, prompt, systemInstruction, modelName);
    return {
        ...fit,
        systemInstruction,
        systemSwapped: false
    };
}

interface ManagerFallbackFitResult {
    ok: boolean;
    prompt: string;
    trimmed?: boolean;
    refused?: boolean;
    reason?: string;
    fit?: SeatFitRecord;
}

function managerPromptEvidenceSnapshot(prompt: string): {
    toolEvidence: string | null;
    analystReports: string | null;
} {
    return {
        toolEvidence: findPromptSection(prompt, 'Tool evidence:')?.core.trim() ?? null,
        analystReports: findPromptSection(prompt, 'Analyst Reports:')?.core.trim() ?? null
    };
}

function managerPromptHasEvidenceSections(prompt: string): boolean {
    const snap = managerPromptEvidenceSnapshot(prompt);
    return snap.toolEvidence !== null || snap.analystReports !== null;
}

function managerEvidenceWouldBeLost(before: string, after: string): boolean {
    const beforeEvidence = managerPromptEvidenceSnapshot(before);
    const afterEvidence = managerPromptEvidenceSnapshot(after);
    if (beforeEvidence.toolEvidence !== null && beforeEvidence.toolEvidence !== afterEvidence.toolEvidence) {
        return true;
    }
    if (beforeEvidence.analystReports !== null && beforeEvidence.analystReports !== afterEvidence.analystReports) {
        return true;
    }
    return false;
}

/**
 * Manager fallback context safety (behind SWARM_MANAGER_1M_CONTEXT):
 * - Bounds come from the target model capability profile, not the provider name.
 * - Content that fits is sent unchanged.
 * - Content that does not fit is trimmed in a defined order; if the trim would
 *   lose Tool evidence / Analyst Reports, the seat records a named unfit result
 *   and stops. It never switches provider because of prompt size.
 */
export function fitManagerPromptForFallback(
    prompt: string,
    systemInstruction: string | undefined,
    provider: string,
    modelName: string,
    _groqMode?: 'chat' | 'morning'
): ManagerFallbackFitResult {
    if (!isManagerLongContextRoutingEnabled()) return { ok: true, prompt };
    if (isFree1MContextModel(provider, modelName)) return { ok: true, prompt };

    const bounds = getSeatFitBounds(provider, modelName, 'manager');
    const sysLen = systemInstruction?.length || 0;
    const payloadForEstimate = systemInstruction ? `${systemInstruction}\n${prompt}` : prompt;
    const rawFitsChars = sysLen + prompt.length <= bounds.maxPromptChars;
    const rawFitsTokens =
        bounds.maxInputTokens === undefined || estimateTokens(payloadForEstimate) <= bounds.maxInputTokens;
    if (rawFitsChars && rawFitsTokens) return { ok: true, prompt };

    const tokenCharBudget = bounds.maxInputTokens !== undefined
        ? Math.max(400, Math.floor(bounds.maxInputTokens * 4) - sysLen - 20)
        : Number.POSITIVE_INFINITY;
    const limitChars = Math.max(1, Math.min(bounds.maxPromptChars - sysLen, tokenCharBudget));
    const fit = fitSeatContent({
        provider,
        model: modelName,
        kind: 'manager',
        systemInstruction: systemInstruction || '',
        prompt,
        trimSteps: [{
            name: 'manager_prompt_trim',
            apply: (candidate) => {
                let limit = limitChars;
                const trim = (limitValue: number) => trimPromptToLimit(candidate, limitValue, {
                    scope: 'manager_fallback',
                    marker: PROMPT_TRIM_MARKER
                }).prompt;
                let trimmed = trim(limit);
                // The token estimate can be stricter than the char budget; keep the
                // explicit marked trimmer shrinking until the target actually fits.
                for (let attempt = 0; attempt < 12; attempt += 1) {
                    if (trimmed === candidate || seatContentFits(systemInstruction || '', trimmed, bounds)) break;
                    limit = Math.max(400, Math.floor(limit * 0.85));
                    const next = trim(limit);
                    if (next === trimmed) break;
                    trimmed = next;
                }
                return trimmed;
            }
        }]
    });
    if (!fit.fits || managerEvidenceWouldBeLost(prompt, fit.prompt)) {
        return {
            ok: false,
            prompt,
            refused: true,
            fit: fit.fit,
            reason: managerPromptHasEvidenceSections(prompt)
                ? 'manager_fallback_evidence_loss'
                : 'seat_content_unfit_for_model'
        };
    }
    if (fit.prompt === prompt) return { ok: true, prompt };
    return { ok: true, prompt: fit.prompt, trimmed: true, fit: fit.fit };
}

// ============================================================================
// Manager prompt fit (from synthesisPipeline.ts)
// ============================================================================

const TRIM_MARKER = PROMPT_TRIM_MARKER;

/**
 * Fits a Manager prompt inside the target model's capability profile: character
 * cap, adapter chat cap when present, and combined system+prompt token cap.
 * AG5: trimming cuts low-value text first, then shrinks memory classes by quota, and only
 * then falls back to the residual tail cut.
 */
export function resolveManagerPromptCeiling(
    provider: string | undefined,
    modelName: string | undefined,
    baseMaxChars: number,
    systemInstruction?: string
): number {
    const caps = getModelCapabilities(provider, modelName);
    const sysLen = systemInstruction?.length || 0;
    const adapterCharCap = caps.chatPromptChars;
    const adapterTpmCharCap = caps.chatTpmBudget !== undefined
        ? Math.max(1500, caps.chatTpmBudget * 4 - sysLen - 400)
        : Number.POSITIVE_INFINITY;
    return adapterCharCap !== undefined
        ? Math.min(baseMaxChars, adapterCharCap, adapterTpmCharCap)
        : baseMaxChars;
}

function trimToolEvidenceToWholeBlocks(promptText: string, maxChars: number): string | null {
    const match = /(?:^|\n)Tool evidence:\n([\s\S]*?)(?=\n\n(?:Game Slate:|Unified Matchup Dossier:|Analyst Reports:|Specialist Coverage:)|$)/i.exec(promptText);
    if (!match) return null;
    const sectionBody = (match[1] ?? '').trim();
    if (!sectionBody || /\[tool evidence omitted/.test(sectionBody)) return null;
    const blocks = sectionBody
        .split(/\n\n+|\n(?=EVENT\s+)/)
        .map((b) => b.trim())
        .filter(Boolean);
    if (blocks.length === 0) return null;
    const matchStart = (match.index ?? 0) + (match[0].startsWith('\n') ? 1 : 0);
    const sectionText = match[0].replace(/^\n/, '');
    const restLen = promptText.length - sectionText.length;
    const prefix = 'Tool evidence:\n';
    const marker = '\n[evidence trimmed]';
    const available = maxChars - restLen - prefix.length - 2 - marker.length;
    if (available < 80) return null;
    const kept: string[] = [];
    let used = 0;
    for (const blk of blocks) {
        const sep = kept.length > 0 ? 2 : 0;
        if (used + sep + blk.length <= available) {
            kept.push(blk);
            used += sep + blk.length;
        }
    }
    if (kept.length === 0) return null;
    const replacement = `Tool evidence:\n${kept.join('\n\n')}${marker}\n\n`;
    return `${promptText.slice(0, matchStart)}${replacement}${promptText.slice(matchStart + sectionText.length)}`;
}

export function fitManagerPromptToProviderCeiling(
    promptText: string,
    systemInstruction: string | undefined,
    provider: string | undefined,
    baseMaxChars: number,
    onDropSection?: (sectionName: string) => void,
    modelName?: string
): { prompt: string; maxChars: number } {
    const caps = getModelCapabilities(provider, modelName);
    const effectiveMaxChars = resolveManagerPromptCeiling(provider, modelName, baseMaxChars, systemInstruction);
    const maxTotalTokens = caps.managerMaxTotalTokens ?? Number.POSITIVE_INFINITY;

    let result = promptText;
    if (result.length > effectiveMaxChars) {
        const blockTrimmed = trimToolEvidenceToWholeBlocks(result, effectiveMaxChars);
        if (blockTrimmed) {
            result = blockTrimmed;
        } else {
            result = trimPromptToLimit(result, effectiveMaxChars, {
                scope: 'manager',
                marker: TRIM_MARKER,
                onDropSection
            }).prompt;
        }
    }

    if (Number.isFinite(maxTotalTokens)) {
        let guard = 0;
        while (guard++ < 6) {
            const combined = systemInstruction ? `${systemInstruction}\n${result}` : result;
            const est = estimateTokens(combined);
            if (est <= maxTotalTokens || result.length <= 800) break;
            const targetLen = Math.max(400, Math.floor(result.length * (maxTotalTokens / Math.max(1, est)) * 0.9) - TRIM_MARKER.length);
            const blockTrimmed = trimToolEvidenceToWholeBlocks(result, targetLen);
            if (!blockTrimmed) {
                // Do not cut inside the last complete EVENT block; keep it whole when it fits the char cap.
                if (/(?:^|\n)Tool evidence:\n[\s\S]*?\bEVENT\s+/.test(result) && result.length <= effectiveMaxChars) break;
                const trimmed = trimPromptToLimit(result, targetLen, {
                    scope: 'manager',
                    marker: TRIM_MARKER,
                    onDropSection
                }).prompt;
                if (trimmed === result) break;
                result = trimmed;
            } else {
                result = blockTrimmed;
            }
        }
    }

    return { prompt: result, maxChars: effectiveMaxChars };
}

// ============================================================================
// Chunk helpers (from analystExecution.ts)
// ============================================================================

export function getProviderChunkLimits(provider: string, model?: string): { maxInputTokens: number; targetChunkTokens: number } {
    const maxInputTokens = getModelCapabilities(provider, model).maxInputTokens;
    const targetChunkTokens = Math.min(Math.floor(maxInputTokens * 0.75), 6000);
    return { maxInputTokens, targetChunkTokens };
}

export const CALLER_SCORECARD_DIRECTIVE =
    'SCORECARD PRIORITY: Prioritize [VERIFIED ANCHOR] rows and NEVER select any team/pick listed under [BLOCKED TRAP - DO NOT BET] or [QUARANTINED <55% ARCHETYPE - BLOCKED].';

const CALLER_SCORECARD_SECTIONS: Array<{ headerRe: RegExp; headerLabel: string; lineRe: RegExp }> = [
    {
        headerRe: /^===\s*PRE-SWARM CONFLUENCE\s*&\s*TRAP SCORECARD\s*===/i,
        headerLabel: '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
        lineRe: /\[(?:VERIFIED ANCHOR|BLOCKED TRAP\s*-\s*DO NOT BET)\]/i
    },
    {
        headerRe: /^===\s*EMPIRICAL ARCHETYPE SCORECARD\s*===/i,
        headerLabel: '=== EMPIRICAL ARCHETYPE SCORECARD ===',
        lineRe: /\[(?:PROVEN\s*>=?\s*75%\s*ARCHETYPE|QUARANTINED\s*<\s*55%\s*ARCHETYPE\s*-\s*BLOCKED)\]/i
    },
    {
        headerRe: /^===\s*LEDGER LOSS GUARDRAILS\s*&\s*COLD SPOTS\s*===/i,
        headerLabel: '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===',
        lineRe: /\[(?:PARLAY\s+)?COLD SPOT\]/i
    }
];

/**
 * Extracts compact caller-supplied scorecard sections from raw payload.data so
 * pre-swarm anchors, blocked traps, quarantined archetypes, and cold spots
 * survive compact slate slicing within provider token budgets.
 */
export function extractCompactCallerScorecards(rawText: string, maxChars?: number): string {
    if (!rawText || typeof rawText !== 'string') return '';
    const lines = rawText.split(/\r?\n/);
    const collectedByPriority: string[][] = CALLER_SCORECARD_SECTIONS.map((): string[] => []);
    let currentIdx = -1;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^===\s*.+?===\s*$/.test(line)) {
            currentIdx = CALLER_SCORECARD_SECTIONS.findIndex(s => s.headerRe.test(line));
            continue;
        }
        if (currentIdx >= 0) {
            const section = CALLER_SCORECARD_SECTIONS[currentIdx];
            const sectionLines = collectedByPriority[currentIdx];
            if (section && sectionLines && section.lineRe.test(line)) {
                sectionLines.push(line);
            }
        }
    }

    const orderedSections: string[] = [];
    for (let i = 0; i < CALLER_SCORECARD_SECTIONS.length; i++) {
        const section = CALLER_SCORECARD_SECTIONS[i];
        const sectionLines = collectedByPriority[i];
        if (section && sectionLines && sectionLines.length > 0) {
            orderedSections.push(`${section.headerLabel}\n${sectionLines.join('\n')}`);
        }
    }

    const combined = orderedSections.join('\n\n').trim();
    if (!combined) return '';
    if (typeof maxChars === 'number' && maxChars > 0 && combined.length > maxChars) {
        return trimAtCleanBoundary(combined, maxChars);
    }
    return combined;
}

/**
 * Trim or fit a data chunk to the provider's dynamic per-call input budget.
 * Guarantees that chunks never overflow the target model's input token budget.
 */
export function fitChunkToProvider(chunk: string, provider: string, total: number, idx: number, overheadChars = 0): string {
    const p = provider?.toLowerCase() || '';
    const header = total > 1 ? `Chunk ${idx + 1}/${total}\n` : '';
    const { maxInputTokens, targetChunkTokens } = getProviderChunkLimits(p);

    const overheadTokens = TokenEstimator.estimatePayloadTokens(overheadChars ? 'x'.repeat(overheadChars) : '');
    const availableTokens = Math.max(250, Math.min(targetChunkTokens, maxInputTokens - overheadTokens));

    const estTokens = TokenEstimator.estimatePayloadTokens(chunk);
    if (estTokens <= availableTokens) return header + chunk;

    const scorecards = extractCompactCallerScorecards(chunk);
    const maxScorecardTokens = Math.max(80, Math.floor(availableTokens * 0.25));
    const cappedScorecards = scorecards
        ? TokenEstimator.truncateToTokens(scorecards, maxScorecardTokens)
        : '';
    const scorecardTokens = cappedScorecards ? TokenEstimator.estimatePayloadTokens(cappedScorecards) + 4 : 0;
    const bodyBudgetTokens = Math.max(120, availableTokens - scorecardTokens);

    const trimmed = TokenEstimator.truncateToTokens(chunk, bodyBudgetTokens);
    const lastBreak = Math.max(trimmed.lastIndexOf('\n'), trimmed.lastIndexOf('|'));
    const cut = lastBreak > trimmed.length * 0.6 ? trimmed.slice(0, lastBreak) : trimmed;
    if (cappedScorecards && !cut.includes('=== PRE-SWARM CONFLUENCE')) {
        return `${header}${cut}\n\n${cappedScorecards}\n[trimmed to fit ${p}]`;
    }
    return `${header}${cut}\n[trimmed to fit ${p}]`;
}


export function trimAtCleanBoundary(text: string, maxChars: number): string {
    if (!text || maxChars <= 0) return '';
    const trimmed = text.trim();
    if (trimmed.length <= maxChars) return trimmed;
    const minCut = Math.floor(maxChars * 0.35);
    const candidates = [
        trimmed.lastIndexOf('\n\n', maxChars),
        trimmed.lastIndexOf('\n', maxChars),
        trimmed.lastIndexOf(' | ', maxChars),
        trimmed.lastIndexOf('; ', maxChars),
        trimmed.lastIndexOf('. ', maxChars)
    ];
    for (const idx of candidates) {
        if (idx >= minCut) {
            return trimmed.slice(0, idx).trimEnd();
        }
    }
    const spaceIdx = trimmed.lastIndexOf(' ', maxChars);
    if (spaceIdx >= minCut) {
        return trimmed.slice(0, spaceIdx).trimEnd();
    }
    return trimmed.slice(0, maxChars).trimEnd();
}

export const LESSONS_SECTION_PREFIX = '\n\nLessons:\n';

export interface LessonFitStats {
    totalLessons: number;
    keptLessons: number;
    droppedLessons: number;
    droppedLessonIds: string[];
    originalChars: number;
    sentChars: number;
    trimmed: boolean;
}

export interface FittedLessonSection extends LessonFitStats {
    section: string;
    text: string;
}

interface ParsedLessonUnit {
    id: string;
    text: string;
    isLesson: boolean;
}

function emptyFittedLessonSection(originalChars = 0, totalLessons = 0): FittedLessonSection {
    return {
        section: '',
        text: '',
        totalLessons,
        keptLessons: 0,
        droppedLessons: totalLessons,
        droppedLessonIds: [],
        originalChars,
        sentChars: 0,
        trimmed: totalLessons > 0
    };
}

/**
 * Fits historical lesson text into a char budget by keeping the highest-ranked
 * complete lessons and dropping the tail. Non-lesson prompt blocks are never
 * touched here; callers pass only the budget available for the lessons section.
 * The returned `section` includes the leading "\n\nLessons:\n" prefix.
 */
export function fitLessonSectionToBudget(historicalContext: string, maxSectionChars: number): FittedLessonSection {
    const raw = String(historicalContext || '').trim();
    if (!raw) return emptyFittedLessonSection(0, 0);
    const prefixLen = LESSONS_SECTION_PREFIX.length;
    const fullSectionLen = prefixLen + raw.length;
    const budget = Number.isFinite(maxSectionChars) ? Math.max(0, Math.floor(maxSectionChars)) : Number.MAX_SAFE_INTEGER;

    const lines = raw.split(/\r?\n/);
    const baselineRe = /^\[Baseline\s+(\d+)\]:\s*/i;
    const baselineHeaderRe = /^Retrieved\s+(\d+)\s+relevant historical baselines from memory:\s*$/i;
    const baselineLines = lines.filter(line => baselineRe.test(line));

    if (baselineLines.length > 0) {
        const headerIndex = lines.findIndex(line => baselineHeaderRe.test(line));
        const originalHeader = headerIndex >= 0
            ? lines[headerIndex]!
            : `Retrieved ${baselineLines.length} relevant historical baselines from memory:`;
        const units: ParsedLessonUnit[] = [];
        let extraIndex = 0;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (i === headerIndex || !line.trim()) continue;
            const match = line.match(baselineRe);
            if (match) {
                units.push({ id: `Baseline ${match[1]}`, text: line, isLesson: true });
            } else {
                units.push({ id: `extra-${++extraIndex}`, text: line, isLesson: false });
            }
        }
        const totalLessons = units.filter(unit => unit.isLesson).length;
        if (budget >= fullSectionLen) {
            return {
                section: `${LESSONS_SECTION_PREFIX}${raw}`,
                text: raw,
                totalLessons,
                keptLessons: totalLessons,
                droppedLessons: 0,
                droppedLessonIds: [],
                originalChars: raw.length,
                sentChars: fullSectionLen,
                trimmed: false
            };
        }
        const buildText = (kept: ParsedLessonUnit[]): string => {
            const keptLessonCount = kept.filter(unit => unit.isLesson).length;
            const header = keptLessonCount === totalLessons
                ? originalHeader
                : `Retrieved ${keptLessonCount} of ${totalLessons} relevant historical baselines from memory:`;
            const body = kept.map(unit => unit.text).join('\n');
            return body ? `${header}\n${body}` : header;
        };
        const kept: ParsedLessonUnit[] = [];
        for (const unit of units) {
            const candidate = buildText([...kept, unit]);
            if (prefixLen + candidate.length <= budget) {
                kept.push(unit);
            } else if (unit.isLesson) {
                break;
            } else {
                break;
            }
        }
        const keptLessons = kept.filter(unit => unit.isLesson).length;
        if (keptLessons === 0) {
            return {
                ...emptyFittedLessonSection(raw.length, totalLessons),
                droppedLessonIds: units.filter(unit => unit.isLesson).map(unit => unit.id)
            };
        }
        const text = buildText(kept);
        const section = `${LESSONS_SECTION_PREFIX}${text}`;
        if (section.length > budget) {
            return {
                ...emptyFittedLessonSection(raw.length, totalLessons),
                droppedLessonIds: units.filter(unit => unit.isLesson).map(unit => unit.id)
            };
        }
        const keptIds = new Set(kept.map(unit => unit.id));
        const droppedIds = units.filter(unit => unit.isLesson && !keptIds.has(unit.id)).map(unit => unit.id);
        return {
            section,
            text,
            totalLessons,
            keptLessons,
            droppedLessons: totalLessons - keptLessons,
            droppedLessonIds: droppedIds,
            originalChars: raw.length,
            sentChars: section.length,
            trimmed: true
        };
    }

    // Generic lesson text (no [Baseline N] markers): keep leading paragraphs or lines whole.
    const genericHeaderMatch = raw.match(/^(Retrieved\s+\d+\s+lessons?[^\n]*|Lessons?):?[ \t]*(?:\r?\n|$)/i);
    const header = genericHeaderMatch ? genericHeaderMatch[0].trim() : '';
    const bodyText = genericHeaderMatch ? raw.slice(genericHeaderMatch[0].length).trim() : raw;
    const paragraphs = bodyText.split(/\r?\n[ \t]*\r?\n+/).map(part => part.trim()).filter(Boolean);
    const rawUnits = paragraphs.length > 1 ? paragraphs : bodyText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const units: ParsedLessonUnit[] = rawUnits.map((text, idx) => ({
        id: `lesson-${idx + 1}`,
        text,
        isLesson: true
    }));
    const totalLessons = units.length;
    if (budget >= fullSectionLen) {
        return {
            section: `${LESSONS_SECTION_PREFIX}${raw}`,
            text: raw,
            totalLessons,
            keptLessons: totalLessons,
            droppedLessons: 0,
            droppedLessonIds: [],
            originalChars: raw.length,
            sentChars: fullSectionLen,
            trimmed: false
        };
    }
    const separator = paragraphs.length > 1 ? '\n\n' : '\n';
    const render = (keptUnits: ParsedLessonUnit[], keptCount: number): string => {
        const renderedHeader = header
            ? (/^Retrieved\s+\d+/i.test(header) ? `Retrieved ${keptCount} of ${totalLessons} lessons:` : header)
            : '';
        const body = keptUnits.map(unit => unit.text).join(separator);
        return renderedHeader ? (body ? `${renderedHeader}\n${body}` : renderedHeader) : body;
    };
    const kept: ParsedLessonUnit[] = [];
    for (const unit of units) {
        const candidate = render([...kept, unit], kept.length + 1);
        if (prefixLen + candidate.length <= budget) {
            kept.push(unit);
        } else {
            break;
        }
    }
    if (kept.length === 0) {
        return {
            ...emptyFittedLessonSection(raw.length, totalLessons),
            droppedLessonIds: units.map(unit => unit.id)
        };
    }
    const text = render(kept, kept.length);
    const section = `${LESSONS_SECTION_PREFIX}${text}`;
    if (section.length > budget) {
        return {
            ...emptyFittedLessonSection(raw.length, totalLessons),
            droppedLessonIds: units.map(unit => unit.id)
        };
    }
    const droppedIds = units.slice(kept.length).map(unit => unit.id);
    return {
        section,
        text,
        totalLessons,
        keptLessons: kept.length,
        droppedLessons: totalLessons - kept.length,
        droppedLessonIds: droppedIds,
        originalChars: raw.length,
        sentChars: section.length,
        trimmed: true
    };
}

// ============================================================================
// Shared critic page selector
// ============================================================================

export interface CriticPagePlanSelection<TTarget, TPlan> {
  candidate: TTarget;
  systemInstruction: string;
  relaxTotalTokens: boolean;
  plan: TPlan;
}

/**
 * Shared critic full-board page selector. Callers supply candidates in their existing
 * order, their system candidate list per candidate, and the page-planning callback.
 * The loop order (candidates, relax flag, system candidates) preserves both the
 * analyst and scorecard-critic planners exactly.
 */
export function selectCriticPagePlan<TTarget, TPlan>(input: {
  candidates: TTarget[];
  systemCandidates: (candidate: TTarget, relaxTotalTokens: boolean) => string[];
  relaxFlags?: boolean[];
  attempt: (candidate: TTarget, systemInstruction: string, relaxTotalTokens: boolean) => TPlan | null;
}): CriticPagePlanSelection<TTarget, TPlan> | null {
  const relaxFlags = input.relaxFlags ?? [false];
  for (const candidate of input.candidates) {
    const systems = input.systemCandidates(candidate, false);
    for (const relaxTotalTokens of relaxFlags) {
      for (const systemInstruction of systems) {
        const plan = input.attempt(candidate, systemInstruction, relaxTotalTokens);
        if (plan) {
          return { candidate, systemInstruction, relaxTotalTokens, plan };
        }
      }
    }
  }
  return null;
}

// ============================================================================
// Manager page segment planner (from managerPageDispatch.ts)
// ============================================================================

export function planManagerFullBoardPageSegment(input: {
  eventIds: string[];
  page: ManagerPageBoardSpec;
  system: string;
  limit: FullBoardLimits;
  headerById: Map<string, GameHeader>;
  entryById: Map<string, UnifiedGameDossierEntry>;
  composePrompt: ManagerPageComposeFn;
}): ReturnType<typeof planFullBoardPages> {
  const headers = input.eventIds
    .map(id => input.headerById.get(id))
    .filter((h): h is GameHeader => Boolean(h));
  if (headers.length !== input.eventIds.length || headers.length === 0) return null;
  const entries = input.eventIds
    .map(id => input.entryById.get(id))
    .filter((e): e is UnifiedGameDossierEntry => Boolean(e));
  return planFullBoardPages({
    headers,
    entries,
    systemInstruction: input.system,
    maxPromptChars: input.limit.maxPromptChars,
    ...(typeof input.limit.maxInputTokens === 'number' && input.limit.maxInputTokens > 0
      ? { maxInputTokens: input.limit.maxInputTokens }
      : {}),
    maxPages: Math.max(1, headers.length),
    maxGamesPerPage: 7,
    preserveFullFields: true,
    headerOptionsLimit: 0,
    toolSchemaChars: 2,
    dossierCharReserve: 96,
    composePrompt: chunk => input.composePrompt({
      headersText: chunk.headersText,
      dossierText: chunk.dossierText,
      eventIds: chunk.eventIds,
      index: input.page.index,
      total: input.page.total,
      chunkIndex: 0,
      chunkTotal: 1,
      ...(input.page.frameText !== undefined ? { frameText: input.page.frameText } : {})
    })
  });
}

// ============================================================================
// Groq prompt cap and history pruning (from providers/groq.ts)
// ============================================================================

const GROQ_FIT_CAPABILITIES = getModelCapabilities('groq', 'openai/gpt-oss-120b');
const GROQ_FIT_CHAT_PROMPT_CHARS = GROQ_FIT_CAPABILITIES.chatPromptChars!;
const GROQ_FIT_MORNING_PROMPT_CHARS = GROQ_FIT_CAPABILITIES.morningPromptChars!;

export function groqPromptCharCap(mode?: unknown): number {
  return mode === 'chat' ? GROQ_FIT_CHAT_PROMPT_CHARS : GROQ_FIT_MORNING_PROMPT_CHARS;
}

export function pruneInputHistory(text: string): string {
  if (!text) return text;
  return text
    .replace(/(?:Historical Baselines|Historical Context|History|Conversation History|Historical Notes|Prior Observations|Recent News|Old News):\s*[\s\S]*?(?=(?:\n\n[A-Z]|\n\n###?|Data Chunk|Metadata|$))/gi, '')
    .replace(/(?:###?\s*(?:Historical Baselines|Historical Context|History|Conversation History|Historical Notes|Prior Rounds|Recent News|Old News)[\s\S]*?)(?=(?:###?|\n\n[A-Z]|Data Chunk|Metadata|$))/gi, '')
    .trim();
}

export function capGroqPrompt(prompt: string, maxChars: number = GROQ_FIT_MORNING_PROMPT_CHARS): string {
  if (!prompt || prompt.length <= maxChars) return prompt;

  // 1. Cut alternate markets, old news, and non-essential commentary first
  const pruned = prompt
    .replace(/(?:###?\s*(?:Alternate Markets|Other Markets|Props|Historical Notes|Recent News|Old News)[\s\S]*?)(?=(?:###?|\n\n[A-Z]|$))/gi, '')
    .replace(/(?:Alternate Markets|Other Lines|Recent News|Old News):\s*[\s\S]*?(?=(?:\n\n|$))/gi, '');

  if (pruned.length <= maxChars) return pruned;

  // 2. If still over maxChars, truncate cleanly to maxChars
  return pruned.slice(0, maxChars);
}

// ============================================================================
// Manager lifecycle prompt fit (from lifecycle.ts)
// ============================================================================

export interface ManagerLifecyclePromptFitInput {
  prompt: string;
  pagePrompts: string[] | null;
  systemInstruction: string;
  provider: string;
  modelName?: string;
  feedback: boolean;
  structuredPageDispatch: boolean;
  onDrop: (message: string) => void;
}

export interface ManagerLifecyclePromptFitResult {
  prompt: string;
  pagePrompts: string[] | null;
}

export function fitManagerLifecyclePrompt(input: ManagerLifecyclePromptFitInput): ManagerLifecyclePromptFitResult {
  const proposerCaps = getModelCapabilities(input.provider, input.modelName);
  if (proposerCaps.chatPromptChars === undefined) {
    return { prompt: input.prompt, pagePrompts: input.pagePrompts };
  }
  const proposerBounds = getSeatFitBounds(input.provider, input.modelName, 'manager');
  const sysPrefix = input.systemInstruction || '';
  const sysLen = sysPrefix.length;
  const adapterTpmCharCap = proposerCaps.chatTpmBudget !== undefined
    ? Math.max(1500, proposerCaps.chatTpmBudget * 4 - sysLen - 400)
    : Number.POSITIVE_INFINITY;
  const safeCharCeiling = Math.min(proposerCaps.chatPromptChars, proposerBounds.maxPromptChars, adapterTpmCharCap);
  const trimToBudget = (text: string, targetPromptLen: number): string => {
    if (text.length <= targetPromptLen) return text;
    return trimPromptToLimit(text, targetPromptLen, {
      scope: 'manager_lifecycle',
      marker: '\n[context trimmed]',
      onDropSection: input.onDrop,
      residualTrim: (pruned, limit) => {
        const critiqueIdx = pruned.indexOf('\n\n[Previous Verification Critique');
        if (critiqueIdx > 400) {
          const suffix = pruned.slice(critiqueIdx);
          const baseBudget = Math.max(300, limit - suffix.length - 30);
          if (baseBudget >= 300) {
            return `${pruned.slice(0, baseBudget)}\n[context trimmed]${suffix}`;
          }
        }
        const allowedIdx = pruned.indexOf('\n\nALLOWED_PROPOSER_ROWS:');
        if (allowedIdx > 200) {
          const allowedEnd = pruned.indexOf('\n\n', allowedIdx + 2);
          const allowedBlock = allowedEnd >= 0 ? pruned.slice(allowedIdx, allowedEnd) : pruned.slice(allowedIdx);
          if (allowedBlock.length < limit - 250) {
            const headBudget = Math.max(200, limit - allowedBlock.length - 30);
            return `${pruned.slice(0, headBudget)}\n[context trimmed]${allowedBlock}`;
          }
        }
        return `${pruned.slice(0, Math.max(200, limit - 20))}\n[context trimmed]`;
      }
    }).prompt;
  };
  const baseMaxCombinedTokens = proposerCaps.managerMaxTotalTokens;
  const maxCombinedTokens = baseMaxCombinedTokens === undefined
    ? Number.POSITIVE_INFINITY
    : Math.min(baseMaxCombinedTokens, input.feedback ? 3800 : Number.POSITIVE_INFINITY);
  const targetCombinedTokens = baseMaxCombinedTokens === undefined
    ? Number.POSITIVE_INFINITY
    : Math.min(maxCombinedTokens, input.feedback ? 3600 : Math.max(0, baseMaxCombinedTokens - 200));
  let executePrompt = input.prompt;
  if (executePrompt.length > safeCharCeiling) {
    executePrompt = trimToBudget(executePrompt, safeCharCeiling);
    input.onDrop('manager lifecycle prompt char ceiling');
  }
  let guard = 0;
  while (guard++ < 5) {
    const combined = sysPrefix ? `${sysPrefix}\n${executePrompt}` : executePrompt;
    const est = estimateTokens(combined);
    if (est <= maxCombinedTokens || executePrompt.length <= 1000) break;
    const targetChars = Math.max(800, Math.floor(executePrompt.length * (targetCombinedTokens / Math.max(1, est)) * 0.92));
    executePrompt = trimToBudget(executePrompt, targetChars);
    input.onDrop('manager lifecycle token ceiling');
  }
  let executePagePrompts = input.pagePrompts;
  if (executePagePrompts && !input.structuredPageDispatch) {
    executePagePrompts = executePagePrompts.map(pagePrompt => {
      let fittedPage = pagePrompt;
      if (fittedPage.length > safeCharCeiling) {
        fittedPage = trimToBudget(fittedPage, safeCharCeiling);
        input.onDrop('manager lifecycle prompt char ceiling');
      }
      let pageGuard = 0;
      while (pageGuard++ < 5) {
        const combined = sysPrefix ? `${sysPrefix}\n${fittedPage}` : fittedPage;
        const est = estimateTokens(combined);
        if (est <= maxCombinedTokens || fittedPage.length <= 1000) break;
        const targetChars = Math.max(800, Math.floor(fittedPage.length * (targetCombinedTokens / Math.max(1, est)) * 0.92));
        fittedPage = trimToBudget(fittedPage, targetChars);
        input.onDrop('manager lifecycle token ceiling');
      }
      return fittedPage;
    });
  }
  return { prompt: executePrompt, pagePrompts: executePagePrompts };
}

// ============================================================================
// Manager betting prompt fit (from synthesisPipeline.ts)
// ============================================================================

export interface ManagerBettingPromptFitInput {
  prompt: string;
  promptCap: number;
  toolEvidenceSection: string;
  cappedToolEvidence: string;
  evidenceChars: number;
  evidenceDropped: boolean;
  cappedCompiledReports: string;
  reportsLabel: string;
  useMorningBoardPrompt: boolean;
  onDropSection: (section: string) => void;
}

export interface ManagerBettingPromptFitResult {
  prompt: string;
  maxChars: number;
  evidenceChars: number;
  evidenceDropped: boolean;
  cappedCompiledReports: string;
  cappedToolEvidence: string;
  toolEvidenceSection: string;
}

export function fitManagerBettingPromptToCap(input: ManagerBettingPromptFitInput): ManagerBettingPromptFitResult {
  const promptCap = input.promptCap;
  let candidate = input.prompt;
  let toolEvidenceSection = input.toolEvidenceSection;
  let cappedToolEvidence = input.cappedToolEvidence;
  let evidenceChars = input.evidenceChars;
  let evidenceDropped = input.evidenceDropped;
  let cappedCompiledReports = input.cappedCompiledReports;
  const reportsLabel = input.reportsLabel;

  // Trim oversize tool evidence by whole event blocks before generic line trimming so at
  // least one complete event survives and the trim marker is preserved.
  if (candidate.length > promptCap && toolEvidenceSection) {
    const prefix = 'Tool evidence:\n';
    const suffix = '\n\n';
    const trimMarker = '\n[evidence trimmed]';
    const restLen = candidate.length - toolEvidenceSection.length;
    const availableForBody = promptCap - restLen - prefix.length - suffix.length;
    const blocks = cappedToolEvidence
      .split(/\n\n+|\n(?=EVENT\s+)|(?==== GAME DOSSIER:)/)
      .map(b => b.trim())
      .filter(Boolean);
    const keptBlocks: string[] = [];
    const totalBlocks = blocks.length;
    const perBlockFloor = totalBlocks > 0 ? Math.max(180, Math.floor((availableForBody - trimMarker.length - totalBlocks * 2) / totalBlocks)) : availableForBody;
    let usedLen = 0;
    for (const blk of blocks) {
      const sepLen = keptBlocks.length > 0 ? 2 : 0;
      if (usedLen + sepLen + blk.length + trimMarker.length <= availableForBody) {
        keptBlocks.push(blk);
        usedLen += sepLen + blk.length;
      } else if (totalBlocks > 1 && availableForBody - usedLen - sepLen - trimMarker.length >= 120) {
        const remainingBudget = Math.min(perBlockFloor, availableForBody - usedLen - sepLen - trimMarker.length);
        if (remainingBudget >= 80) {
          keptBlocks.push(blk.slice(0, Math.max(0, remainingBudget - 3)) + '...');
          usedLen += sepLen + remainingBudget;
        }
      }
    }
    if (keptBlocks.length > 0) {
      const trimmedBody = `${keptBlocks.join('\n\n')}${trimMarker}`;
      toolEvidenceSection = `${prefix}${trimmedBody}${suffix}`;
      evidenceChars = trimmedBody.length;
      evidenceDropped = false;
    } else {
      toolEvidenceSection = 'Tool evidence:\n[tool evidence omitted: over budget]\n\n';
      evidenceChars = 0;
      evidenceDropped = true;
    }
    candidate = replacePromptSectionText(candidate, 'Tool evidence:', toolEvidenceSection);
  }
  if (candidate.length > promptCap) {
    const trimmed = trimPromptToLimit(candidate, promptCap, {
      scope: 'manager_betting',
      stopBeforeResidual: true,
      onDropSection: input.onDropSection
    });
    if (trimmed.freedChars > 0) {
      candidate = trimmed.prompt;
      const evidenceSection = findPromptSection(candidate, 'Tool evidence:');
      if (evidenceSection) {
        cappedToolEvidence = evidenceSection.core.trim();
        evidenceChars = cappedToolEvidence.length;
        toolEvidenceSection = `Tool evidence:\n${cappedToolEvidence}\n\n`;
      } else {
        cappedToolEvidence = '';
        evidenceChars = 0;
        toolEvidenceSection = '';
      }
      const reportsSection = findPromptSection(candidate, reportsLabel);
      if (reportsSection) {
        cappedCompiledReports = reportsSection.core.trim();
      }
    }
  }
  // Final hard backstop: ensure Manager betting prompt never exceeds promptCap.
  if (candidate.length > promptCap) {
    const overflow = candidate.length - promptCap;
    if (cappedCompiledReports.length > overflow + 200) {
      cappedCompiledReports = cappedCompiledReports.slice(0, cappedCompiledReports.length - overflow - 20) + '\n…[reports trimmed]';
      candidate = replacePromptSectionText(candidate, reportsLabel, `${reportsLabel}\n${cappedCompiledReports}`);
    }
    if (candidate.length > promptCap) {
      const trimmed = trimPromptToLimit(candidate, promptCap, {
        scope: 'manager_betting',
        onDropSection: input.onDropSection
      });
      candidate = trimmed.prompt;
    }
    if (candidate.length > promptCap) {
      candidate = candidate.slice(0, Math.max(0, promptCap - 16)) + '\n[prompt capped]';
    }
  }
  return {
    prompt: candidate,
    maxChars: promptCap,
    evidenceChars,
    evidenceDropped,
    cappedCompiledReports,
    cappedToolEvidence,
    toolEvidenceSection
  };
}
