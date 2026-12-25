import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface LessonRule {
  id: string;
  title: string;
  text: string;
  status: string;
  games: number;
  wins: number;
  losses: number;
  pushes: number;
  applied: string[];
  structured: boolean;
  blockStart?: number;
  blockEnd?: number;
  fields?: Record<string, string>;
}

export interface LessonObservation {
  id: string;
  date?: string;
  text: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface LessonsDocument {
  path: string;
  rawText: string;
  hash: string;
  version: string;
  rules: LessonRule[];
  observations: LessonObservation[];
}

export interface ShadowLessonApplied {
  id: string;
  kind: 'rule' | 'observation';
  text: string;
  title?: string;
  status?: string;
  games?: number;
  wins?: number;
  losses?: number;
  pushes?: number;
  applied?: string[];
  date?: string;
}

export interface ShadowLessonsSummary {
  path: string | null;
  provided: boolean;
  hash: string | null;
  version: string | null;
  ruleCount: number;
  observationCount: number;
  rulesApplied: ShadowLessonApplied[];
  observationsApplied: ShadowLessonApplied[];
  rulesOmitted: ShadowLessonApplied[];
  observationsOmitted: ShadowLessonApplied[];
  promptSeats: string[];
}

export interface RenderedLessonIds {
  ruleIds: string[];
  observationIds: string[];
}

export interface RuleLedgerEntry {
  games: number;
  wins: number;
  losses: number;
  pushes: number;
  applied: string[];
}

export interface LessonRuleUpdateRecord {
  ruleId: string;
  counted: boolean;
  result: string | null;
  gamesBefore: number;
  gamesAfter: number;
  winsAfter: number;
  lossesAfter: number;
  pushesAfter: number;
  applied: string[];
}

interface LineInfo {
  text: string;
  start: number;
  end: number;
}

function normalizeNewlines(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitLines(raw: string): LineInfo[] {
  const lines = raw.split('\n');
  const out: LineInfo[] = [];
  let offset = 0;
  for (const text of lines) {
    out.push({ text, start: offset, end: offset + text.length });
    offset += text.length + 1;
  }
  return out;
}

function computeHash(rawText: string): { hash: string; version: string } {
  const hex = createHash('sha256').update(rawText).digest('hex');
  return { hash: `sha256:${hex}`, version: hex.slice(0, 12) };
}

function toInt(value: string | undefined, fallback = 0): number {
  if (!value) return fallback;
  const n = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseApplied(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(new Set(String(value).split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean)));
}

function normalizeFieldKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function parseFieldLine(line: string): { key: string; value: string } | null {
  const bullet = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/);
  const candidate = bullet ? bullet[1]! : line.trim();
  const m = candidate.match(/^\*{0,2}([A-Za-z][A-Za-z0-9 _-]*?)\*{0,2}\s*:\s*(.*)$/);
  if (!m) return null;
  const key = normalizeFieldKey(m[1]!);
  if (!key) return null;
  return { key, value: (m[2] || '').trim() };
}

function renderStructuredRuleBlock(rule: LessonRule): string {
  const lines = [
    `### ${rule.id}: ${rule.title || rule.text}`,
    `- status: ${rule.status}`,
    `- rule: ${rule.text}`,
    `- games: ${rule.games}`,
    `- wins: ${rule.wins}`,
    `- losses: ${rule.losses}`,
    `- pushes: ${rule.pushes}`,
    `- applied: ${rule.applied.join(', ')}`,
  ];
  const known = new Set([
    'status',
    'rule',
    'text',
    'description',
    'rule_text',
    'games',
    'game_count',
    'wins',
    'losses',
    'pushes',
    'applied',
    'applied_when',
    'applied_dates',
  ]);
  for (const [key, value] of Object.entries(rule.fields || {})) {
    if (known.has(key) || !value.trim()) continue;
    lines.push(`- ${key}: ${value}`);
  }
  return lines.join('\n');
}

function parseStructuredBlock(
  lines: LineInfo[],
  headingIndex: number
): { rule: LessonRule; lastContentLine: number } | null {
  const heading = lines[headingIndex]!.text;
  const hm = heading.match(/^(#{2,4})\s+(RULE-[A-Za-z0-9][A-Za-z0-9_-]*)\s*[:—-]?\s*(.*)$/);
  if (!hm) return null;
  const level = hm[1]!.length;
  const id = hm[2]!;
  const title = (hm[3] || '').trim();
  const fields: Record<string, string> = {};
  let lastContentLine = headingIndex;
  for (let j = headingIndex + 1; j < lines.length; j += 1) {
    const text = lines[j]!.text;
    const nextHeading = text.match(/^(#{1,6})\s+/);
    if (nextHeading && nextHeading[1]!.length <= level) break;
    if (/^#{1,6}\s+/.test(text)) break;
    if (text.trim()) {
      const field = parseFieldLine(text);
      if (field && !(field.key in fields)) fields[field.key] = field.value;
      lastContentLine = j;
    }
  }
  const ruleText =
    fields.rule || fields.text || fields.description || fields.rule_text || title || id;
  const rule: LessonRule = {
    id,
    title: title || ruleText,
    text: ruleText,
    status: fields.status || 'active',
    games: toInt(fields.games ?? fields.game_count, 0),
    wins: toInt(fields.wins, 0),
    losses: toInt(fields.losses, 0),
    pushes: toInt(fields.pushes, 0),
    applied: parseApplied(fields.applied ?? fields.applied_when ?? fields.applied_dates),
    structured: true,
    blockStart: lines[headingIndex]!.start,
    blockEnd: lines[lastContentLine]!.end,
    fields,
  };
  return { rule, lastContentLine };
}

function parseRuleLedger(rawText: string): Map<string, RuleLedgerEntry> {
  const ledger = new Map<string, RuleLedgerEntry>();
  const lines = splitLines(normalizeNewlines(rawText));
  for (const line of lines) {
    const m = line.text.match(
      /^\s*[-*]\s+(RULE-[A-Za-z0-9][A-Za-z0-9_-]*)\s*\|\s*games:\s*(\d+)\s*\|\s*wins:\s*(\d+)\s*\|\s*losses:\s*(\d+)\s*\|\s*pushes:\s*(\d+)\s*\|\s*applied:\s*(.*)$/
    );
    if (!m) continue;
    ledger.set(m[1]!, {
      games: toInt(m[2], 0),
      wins: toInt(m[3], 0),
      losses: toInt(m[4], 0),
      pushes: toInt(m[5], 0),
      applied: parseApplied(m[6]),
    });
  }
  return ledger;
}

export function parseLessonsMarkdown(rawInput: string, filePath: string = ''): LessonsDocument {
  const rawText = normalizeNewlines(rawInput);
  const lines = splitLines(rawText);
  const rules: LessonRule[] = [];
  const observations: LessonObservation[] = [];
  const structuredLineIndices = new Set<number>();

  let i = 0;
  while (i < lines.length) {
    const parsed = parseStructuredBlock(lines, i);
    if (!parsed) {
      i += 1;
      continue;
    }
    rules.push(parsed.rule);
    for (let j = i; j <= parsed.lastContentLine; j += 1) structuredLineIndices.add(j);
    i = parsed.lastContentLine + 1;
  }

  let section = '';
  let autoRule = 0;
  let autoObs = 0;
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (structuredLineIndices.has(idx)) continue;
    const line = lines[idx]!;
    const text = line.text;
    const h2 = text.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      section = h2[1]!.trim().toLowerCase();
      continue;
    }
    if (/^#{1,6}\s+/.test(text)) continue;
    const bullet = text.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/);
    if (!bullet) continue;
    const body = bullet[1]!.trim();
    if (!body) continue;

    if (/^rule\s+records?$/i.test(section)) {
      // Rule ledger lines are parsed separately and merged after all sections are read.
      continue;
    }

    if (/^(rules?|current rules?|lessons?|rules?\s*&\s*observations?)$/i.test(section)) {
      const explicit = body.match(/^\[?(RULE-[A-Za-z0-9][A-Za-z0-9_-]*)\]?\s*[:\-—–]?\s*(.*)$/);
      autoRule += 1;
      const id = explicit ? explicit[1]! : `RULE-AUTO-${String(autoRule).padStart(3, '0')}`;
      const ruleTextRaw = explicit ? explicit[2]! : body;
      const ruleText = ruleTextRaw.replace(/^\*\*(.*)\*\*$/, '$1').trim();
      if (!ruleText) continue;
      rules.push({
        id,
        title: ruleText,
        text: ruleText,
        status: 'active',
        games: 0,
        wins: 0,
        losses: 0,
        pushes: 0,
        applied: [],
        structured: false,
      });
      continue;
    }

    if (/^(observations?|single-game observations?|observations?\s*&\s*notes?|notes?)$/i.test(section)) {
      let rest = body;
      let id = '';
      let date: string | undefined;
      for (let pass = 0; pass < 3; pass += 1) {
        if (!id) {
          const idm = rest.match(/^\[?(OBS-[A-Za-z0-9][A-Za-z0-9_-]*)\]?\s*/);
          if (idm) {
            id = idm[1]!;
            rest = rest.slice(idm[0].length);
            continue;
          }
        }
        if (!date) {
          const dm = rest.match(/^\[?(\d{4}-\d{2}-\d{2})\]?\s*/);
          if (dm) {
            date = dm[1]!;
            rest = rest.slice(dm[0].length);
            continue;
          }
        }
        break;
      }
      if (!date) {
        const anyDate = rest.match(/\b(\d{4}-\d{2}-\d{2})\b/);
        if (anyDate) date = anyDate[1]!;
      }
      autoObs += 1;
      if (!id) id = `OBS-${String(autoObs).padStart(3, '0')}`;
      const obsText = rest.replace(/^[:\-—–]\s*/, '').trim();
      if (!obsText) continue;
      observations.push({
        id,
        ...(date ? { date } : {}),
        text: obsText,
        lineStart: line.start,
        lineEnd: line.end,
      });
    }
  }

  const ledger = parseRuleLedger(rawText);
  for (const rule of rules) {
    if (rule.structured) continue;
    const entry = ledger.get(rule.id);
    if (!entry) continue;
    rule.games = entry.games;
    rule.wins = entry.wins;
    rule.losses = entry.losses;
    rule.pushes = entry.pushes;
    rule.applied = [...entry.applied];
  }

  const { hash, version } = computeHash(rawText);
  return { path: filePath, rawText, hash, version, rules, observations };
}

export async function loadLessonsDocument(filePath: string): Promise<LessonsDocument> {
  const resolved = path.resolve(filePath);
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (err: any) {
    throw new Error(`Could not read lessons file at ${resolved}: ${err?.message || err}`);
  }
  return parseLessonsMarkdown(text, resolved);
}

const ACTIVE_RULE_STATUSES = new Set(['active', 'validated', 'candidate']);
const MAX_PROMPT_LESSONS = 12;

function isActiveLessonRule(rule: LessonRule): boolean {
  return ACTIVE_RULE_STATUSES.has(String(rule.status || '').trim().toLowerCase());
}

function newestLessonDate(values: Array<string | undefined>): string {
  let newest = '';
  for (const value of values) {
    if (!value) continue;
    const match = String(value).match(
      /\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/
    );
    if (match && match[0] > newest) newest = match[0];
  }
  return newest;
}

function ruleRecencyDate(rule: LessonRule): string {
  return newestLessonDate([
    ...rule.applied,
    rule.fields?.updated,
    rule.fields?.updated_at,
    rule.fields?.last_updated,
    rule.fields?.last_applied,
  ]);
}

function compareLessonsNewestFirst(
  a: { id: string; date: string },
  b: { id: string; date: string }
): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

type RankedPromptLesson =
  | { kind: 'rule'; id: string; date: string; rule: LessonRule }
  | { kind: 'observation'; id: string; date: string; observation: LessonObservation };

export function renderLessonsPromptBlock(doc: LessonsDocument): string {
  const activeRules: RankedPromptLesson[] = doc.rules
    .filter(isActiveLessonRule)
    .map((rule) => ({ kind: 'rule', id: rule.id, date: ruleRecencyDate(rule), rule }));
  const observations: RankedPromptLesson[] = doc.observations.map((observation) => ({
    kind: 'observation',
    id: observation.id,
    date: newestLessonDate([observation.date]),
    observation,
  }));
  const ranked = [...activeRules, ...observations].sort(compareLessonsNewestFirst);
  if (ranked.length === 0) return '';
  const rendered = ranked.slice(0, MAX_PROMPT_LESSONS);
  const omittedCount = ranked.length - rendered.length;
  const lines: string[] = [
    `Jarvis Shadow Lessons (version ${doc.version}, hash ${doc.hash})`,
    `Lessons: ${rendered.length} applied, ${omittedCount} omitted (cap ${MAX_PROMPT_LESSONS}, newest first).`,
  ];
  const renderedRules: LessonRule[] = [];
  const renderedObservations: LessonObservation[] = [];
  for (const entry of rendered) {
    if (entry.kind === 'rule') renderedRules.push(entry.rule);
    else renderedObservations.push(entry.observation);
  }
  if (renderedRules.length > 0) {
    lines.push('Rules (apply validated rules; candidate/one-game rules need caution):');
    for (const rule of renderedRules) {
      const stats = `${rule.games}G ${rule.wins}-${rule.losses}-${rule.pushes}`;
      const applied = rule.applied.length > 0 ? `; applied: ${rule.applied.join(', ')}` : '';
      lines.push(`- [${rule.id}] (${rule.status}; ${stats}${applied}) ${rule.text}`);
    }
  }
  if (renderedObservations.length > 0) {
    lines.push('Observations (single-game context, not validated rules):');
    for (const obs of renderedObservations) {
      lines.push(`- [${obs.id}]${obs.date ? ` (${obs.date})` : ''} ${obs.text}`);
    }
  }
  if (omittedCount > 0) {
    lines.push(
      `- ... ${omittedCount} more lesson${omittedCount === 1 ? '' : 's'} omitted (cap ${MAX_PROMPT_LESSONS}, newest first).`
    );
  }
  lines.push(
    'Use these lessons when choosing picks. Cite applicable ids in the summary or pick reasoning as [ID]. Do not treat a one-game observation as a validated rule.'
  );
  return lines.join('\n');
}

/**
 * Splits a rendered lessons prompt block whole at lesson boundaries into
 * numbered pages with continuation markers. Returns null when one lesson
 * cannot fit the page budget (the block cannot be cut or dropped).
 */
export function splitLessonsPromptBlock(block: string, maxChars: number): string[] | null {
  const raw = String(block || '').trim();
  if (!raw) return [];
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null;
  if (raw.length <= maxChars) return [raw];

  const lines = raw.split(/\r?\n/);
  const headerLines: string[] = [];
  const footerLines: string[] = [];
  const trailingLines: string[] = [];
  let items: Array<{ section: string; lines: string[] }> = [];
  let currentSection = '';
  let currentItem: { section: string; lines: string[] } | null = null;
  let sawLesson = false;
  let inFooter = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (inFooter) {
      footerLines.push(line);
      continue;
    }
    if (/^Use these lessons\b/i.test(trimmed)) {
      inFooter = true;
      currentItem = null;
      footerLines.push(line);
      continue;
    }
    if (/^-\s*\.\.\.\s*\d+\s+more lesson/i.test(trimmed)) {
      trailingLines.push(line);
      currentItem = null;
      continue;
    }
    if (/^-\s+/.test(line)) {
      sawLesson = true;
      currentItem = { section: currentSection, lines: [line] };
      items.push(currentItem);
      continue;
    }
    if (currentItem && trimmed) {
      currentItem.lines.push(line);
      continue;
    }
    if (!trimmed) continue;
    if (!sawLesson) {
      if (/^(?:Rules|Observations|Lessons)\b/i.test(trimmed)) {
        currentSection = line;
      } else {
        headerLines.push(line);
      }
      continue;
    }
    currentSection = line;
  }

  if (items.length === 0) {
    // Plain-text lesson blocks without bullet markers: treat each non-empty line
    // as one lesson boundary so the block can still be paged whole without cutting.
    const fallbackHeader: string[] = [];
    const fallbackFooter: string[] = [];
    const fallbackItems: Array<{ section: string; lines: string[] }> = [];
    let fallbackSection = '';
    let fallbackFooterMode = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^Use these lessons\b/i.test(trimmed)) {
        fallbackFooterMode = true;
        fallbackFooter.push(line);
        continue;
      }
      if (fallbackFooterMode) {
        fallbackFooter.push(line);
        continue;
      }
      if (fallbackItems.length === 0 && /^Jarvis Shadow Lessons\b/i.test(trimmed)) {
        fallbackHeader.push(line);
        continue;
      }
      if (/^(?:Rules|Observations|Lessons)\b/i.test(trimmed) && /:\s*$/.test(trimmed)) {
        fallbackSection = line;
        continue;
      }
      fallbackItems.push({ section: fallbackSection, lines: [line] });
    }
    if (fallbackItems.length === 0) return null;
    headerLines.length = 0;
    headerLines.push(...fallbackHeader);
    footerLines.length = 0;
    footerLines.push(...fallbackFooter);
    items = fallbackItems;
  }
  items = items.map((item) => ({ ...item }));
  const headerBase = headerLines.length > 0
    ? headerLines.join('\n').trim()
    : 'Jarvis Shadow Lessons';
  const footer = footerLines.join('\n').trim();
  const trailing = trailingLines.join('\n').trim();

  const renderPage = (
    group: Array<{ section: string; lines: string[] }>,
    index: number,
    total: number,
    includeTrailing: boolean,
  ): string => {
    const header =
      `${headerBase} — page ${index + 1}/${total}` +
      (index > 0 ? ' (continued from previous page)' : '');
    const body: string[] = [];
    let lastSection: string | null = null;
    for (const item of group) {
      if (item.section && item.section !== lastSection) {
        body.push(item.section);
        lastSection = item.section;
      }
      body.push(...item.lines);
    }
    if (includeTrailing && trailing) body.push(trailing);
    if (footer) body.push(footer);
    const marker = index < total - 1
      ? `[Lessons page ${index + 1}/${total} — continued on next page]`
      : `[Lessons page ${index + 1}/${total} — end of lessons]`;
    return [header, ...body, marker].join('\n');
  };

  // Estimate with wide page numbers so the final real page labels never grow past the budget.
  const totalPlaceholder = 999;
  const groups: Array<Array<{ section: string; lines: string[] }>> = [];
  let group: Array<{ section: string; lines: string[] }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const isLast = i === items.length - 1;
    const candidate = [...group, item];
    const estimate = renderPage(candidate, groups.length, totalPlaceholder, isLast);
    if (estimate.length <= maxChars) {
      group = candidate;
      continue;
    }
    if (group.length === 0) return null;
    groups.push(group);
    const singleEstimate = renderPage([item], groups.length, totalPlaceholder, isLast);
    if (singleEstimate.length > maxChars) return null;
    group = [item];
  }
  if (group.length > 0) groups.push(group);

  const total = groups.length;
  const rendered = groups.map((entries, index) =>
    renderPage(entries, index, total, index === total - 1)
  );
  if (rendered.some((page) => page.length > maxChars)) return null;
  return rendered;
}

export function extractRenderedLessonIdsFromText(text: string): RenderedLessonIds {
  const ruleIds: string[] = [];
  const observationIds: string[] = [];
  const seenRules = new Set<string>();
  const seenObservations = new Set<string>();
  for (const match of String(text || '').matchAll(/\[(RULE-[A-Za-z0-9][A-Za-z0-9_-]*)\]/g)) {
    const id = match[1]!;
    if (!seenRules.has(id)) {
      seenRules.add(id);
      ruleIds.push(id);
    }
  }
  for (const match of String(text || '').matchAll(/\[(OBS-[A-Za-z0-9][A-Za-z0-9_-]*)\]/g)) {
    const id = match[1]!;
    if (!seenObservations.has(id)) {
      seenObservations.add(id);
      observationIds.push(id);
    }
  }
  return { ruleIds, observationIds };
}

export function collectRenderedLessonIds(
  pages: Array<{ prompt?: string }>
): RenderedLessonIds {
  const text = (pages || []).map((page) => String(page?.prompt || '')).join('\n');
  return extractRenderedLessonIdsFromText(text);
}

export function summarizeLessons(
  doc: LessonsDocument | null | undefined,
  promptSeats: string[],
  rendered?: RenderedLessonIds
): ShadowLessonsSummary {
  if (!doc) {
    return {
      path: null,
      provided: false,
      hash: null,
      version: null,
      ruleCount: 0,
      observationCount: 0,
      rulesApplied: [],
      observationsApplied: [],
      rulesOmitted: [],
      observationsOmitted: [],
      promptSeats: [],
    };
  }
  const appliedRuleIds = rendered ? new Set(rendered.ruleIds) : null;
  const appliedObservationIds = rendered ? new Set(rendered.observationIds) : null;
  const rules = doc.rules.map((rule) => ({
    id: rule.id,
    kind: 'rule' as const,
    title: rule.title,
    text: rule.text,
    status: rule.status,
    games: rule.games,
    wins: rule.wins,
    losses: rule.losses,
    pushes: rule.pushes,
    applied: [...rule.applied],
  }));
  const observations = doc.observations.map((obs) => ({
    id: obs.id,
    kind: 'observation' as const,
    text: obs.text,
    ...(obs.date ? { date: obs.date } : {}),
  }));
  return {
    path: doc.path || null,
    provided: true,
    hash: doc.hash,
    version: doc.version,
    ruleCount: doc.rules.length,
    observationCount: doc.observations.length,
    rulesApplied: appliedRuleIds ? rules.filter((rule) => appliedRuleIds.has(rule.id)) : rules,
    observationsApplied: appliedObservationIds
      ? observations.filter((obs) => appliedObservationIds.has(obs.id))
      : observations,
    rulesOmitted: appliedRuleIds ? rules.filter((rule) => !appliedRuleIds.has(rule.id)) : [],
    observationsOmitted: appliedObservationIds
      ? observations.filter((obs) => !appliedObservationIds.has(obs.id))
      : [],
    promptSeats: promptSeats.length > 0 ? [...promptSeats] : [],
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function joinUpdate(raw: string, block: string, heading: string): string {
  const headingRx = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, 'm');
  const hm = raw.match(headingRx);
  if (hm && hm.index !== undefined) {
    const afterHeading = hm.index + hm[0].length;
    const rest = raw.slice(afterHeading);
    const next = rest.match(/\n##\s+/);
    const sectionEnd = next && next.index !== undefined ? afterHeading + next.index : raw.length;
    const before = raw.slice(0, sectionEnd).replace(/\s*$/, '');
    const after = raw.slice(sectionEnd).replace(/^\n+/, '');
    return `${before}\n\n${block}${after ? `\n\n${after}` : '\n'}`;
  }
  const base = raw.replace(/\s*$/, '');
  return `${base ? `${base}\n\n` : ''}## ${heading}\n\n${block}\n`;
}

/** Insert or replace a marker-delimited managed block inside a markdown section. */
export function upsertManagedEntry(
  rawInput: string,
  heading: string,
  startMarker: string,
  endMarker: string,
  content: string
): string {
  const raw = normalizeNewlines(rawInput);
  const block = `${startMarker}\n${content}\n${endMarker}`;
  const start = raw.indexOf(startMarker);
  const end = start >= 0 ? raw.indexOf(endMarker, start + startMarker.length) : -1;
  if (start >= 0 && end >= 0) {
    const after = raw.slice(end + endMarker.length).replace(/^\n+/, '');
    return `${raw.slice(0, start)}${block}${after ? `\n\n${after}` : '\n'}`;
  }
  return joinUpdate(raw, block, heading);
}

function insertLineIntoSection(rawInput: string, sectionRx: RegExp, line: string): string {
  const raw = normalizeNewlines(rawInput);
  const lines = splitLines(raw);
  let headingLine: LineInfo | null = null;
  for (const l of lines) {
    if (sectionRx.test(l.text)) {
      headingLine = l;
      break;
    }
  }
  if (!headingLine) {
    const base = raw.replace(/\s*$/, '');
    const heading = sectionRx.source.includes('Observation') ? '## Observations' : '## Notes';
    return `${base ? `${base}\n\n` : ''}${heading}\n\n${line}\n`;
  }
  const rest = raw.slice(headingLine.end);
  const next = rest.match(/\n##\s+/);
  const sectionEnd = next && next.index !== undefined ? headingLine.end + next.index : raw.length;
  const before = raw.slice(0, sectionEnd).replace(/\s*$/, '');
  const after = raw.slice(sectionEnd).replace(/^\n+/, '');
  return `${before}\n${line}${after ? `\n\n${after}` : '\n'}`;
}

export function upsertObservationLine(
  rawInput: string,
  params: { id: string; date: string; text: string }
): string {
  const raw = normalizeNewlines(rawInput);
  const line = `- [${params.date}] [${params.id}] ${params.text}`;
  const lines = splitLines(raw);
  const existing = lines.find((l) => l.text.includes(`[${params.id}]`));
  if (existing) {
    return `${raw.slice(0, existing.start)}${line}${raw.slice(existing.end)}`;
  }
  return insertLineIntoSection(raw, /^##\s+Observations?\b/i, line);
}

function renderRuleLedger(entries: Map<string, RuleLedgerEntry>): string {
  return Array.from(entries.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([id, entry]) =>
        `- ${id} | games: ${entry.games} | wins: ${entry.wins} | losses: ${entry.losses} | pushes: ${entry.pushes} | applied: ${entry.applied.join(', ')}`
    )
    .join('\n');
}

export function updateLessonsForAudit(
  doc: LessonsDocument,
  params: {
    date: string;
    observationId: string;
    observationText: string;
    auditBlockContent: string;
    citedRuleResults: Record<string, 'win' | 'loss' | 'push' | 'pending' | 'no_play'>;
  }
): { rawText: string; ruleUpdates: LessonRuleUpdateRecord[] } {
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const ruleUpdates: LessonRuleUpdateRecord[] = [];
  const ledger = parseRuleLedger(doc.rawText);
  let ledgerChanged = false;

  for (const rule of doc.rules) {
    const result = params.citedRuleResults[rule.id] ?? null;
    const alreadyApplied = rule.applied.includes(params.date);
    if (!result || result === 'pending' || result === 'no_play' || alreadyApplied) {
      ruleUpdates.push({
        ruleId: rule.id,
        counted: false,
        result,
        gamesBefore: rule.games,
        gamesAfter: rule.games,
        winsAfter: rule.wins,
        lossesAfter: rule.losses,
        pushesAfter: rule.pushes,
        applied: [...rule.applied],
      });
      continue;
    }
    const updated: LessonRule = {
      ...rule,
      games: rule.games + 1,
      wins: rule.wins + (result === 'win' ? 1 : 0),
      losses: rule.losses + (result === 'loss' ? 1 : 0),
      pushes: rule.pushes + (result === 'push' ? 1 : 0),
      applied: [...rule.applied, params.date],
    };
    if (rule.structured && rule.blockStart !== undefined && rule.blockEnd !== undefined) {
      replacements.push({
        start: rule.blockStart,
        end: rule.blockEnd,
        text: renderStructuredRuleBlock(updated),
      });
    } else {
      ledger.set(rule.id, {
        games: updated.games,
        wins: updated.wins,
        losses: updated.losses,
        pushes: updated.pushes,
        applied: updated.applied,
      });
      ledgerChanged = true;
    }
    ruleUpdates.push({
      ruleId: rule.id,
      counted: true,
      result,
      gamesBefore: rule.games,
      gamesAfter: updated.games,
      winsAfter: updated.wins,
      lossesAfter: updated.losses,
      pushesAfter: updated.pushes,
      applied: updated.applied,
    });
  }

  let raw = doc.rawText;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    raw = `${raw.slice(0, replacement.start)}${replacement.text}${raw.slice(replacement.end)}`;
  }

  if (ledgerChanged) {
    raw = upsertManagedEntry(
      raw,
      'Rule Records',
      '<!-- SHADOW-RULE-RECORDS:START -->',
      '<!-- SHADOW-RULE-RECORDS:END -->',
      renderRuleLedger(ledger)
    );
  }

  raw = upsertObservationLine(raw, {
    id: params.observationId,
    date: params.date,
    text: params.observationText,
  });
  raw = upsertManagedEntry(
    raw,
    'Daily Audit Log',
    `<!-- SHADOW-AUDIT:${params.date}:START -->`,
    `<!-- SHADOW-AUDIT:${params.date}:END -->`,
    params.auditBlockContent
  );

  return { rawText: raw, ruleUpdates };
}

export async function writeLessonsTextSafely(filePath: string, rawText: string): Promise<void> {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${Date.now()}`);
  await writeFile(tmp, rawText.endsWith('\n') ? rawText : `${rawText}\n`, 'utf8');
  await rename(tmp, resolved);
}

export function appendPickLogLineToText(rawInput: string, date: string, line: string): string {
  return upsertManagedEntry(
    rawInput,
    'Daily Pick Log',
    `<!-- SHADOW-PICK:${date}:START -->`,
    `<!-- SHADOW-PICK:${date}:END -->`,
    line
  );
}
