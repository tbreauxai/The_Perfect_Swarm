/**
 * AG5: deterministic prompt trimmer for manager seats.
 *
 * Order when a prompt is over its provider limit:
 *   1. low-value text: duplicate lines, stale lines, verbose evidence lines, already-cited evidence
 *   2. memory classes: Cluster Digests and Historical Baselines, shrunk evenly by per-class quotas
 *   3. residual cut supplied by the caller (or a tail cut with the standard marker)
 *
 * Memory classes never lose their last kept item while room remains. The keep-one minimums and
 * every quota live in the named constants below.
 */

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
