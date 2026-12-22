import { parseGameHeaders, type GameHeader } from './context/gameHeaders.ts';
import { MAX_SLATE_EVENTS } from './contract/wireContract.ts';

/**
 * Named exclusion rules for the caller-side parlay trigger planner.
 * These mirror the parlay-run slate eligibility rules (upcoming, today's
 * America/Chicago slate date, priced main-market option) and add explicit
 * accounting for malformed or missing event context.
 */
export const PARLAY_TRIGGER_RULES = {
  invalid_event_id: 'Event id must be a non-empty string.',
  duplicate_event_id: 'Duplicate event id in the caller eventIds list.',
  missing_slate_context: 'Event id has no compact slate header or game dossier in data.',
  not_today_ct: "Event commence time is not on the slate's America/Chicago date.",
  event_already_started: 'Event commence time is not in the future.',
  no_priced_main_market_option:
    'Event has no FanDuel-preferred priced moneyline, spread, or total option.'
} as const;

export type ParlayTriggerExclusionRule = keyof typeof PARLAY_TRIGGER_RULES;

export interface ParlayTriggerExclusion {
  eventId: string;
  rule: ParlayTriggerExclusionRule;
  detail?: string;
}

export interface ParlayTriggerBatch {
  index: number;
  eventIds: string[];
  /** Full context for the events in this batch; eligible dossier text is not trimmed. */
  data: string;
}

export interface ParlayTriggerPlan {
  inputCount: number;
  uniqueEventCount: number;
  eligibleEventIds: string[];
  batches: ParlayTriggerBatch[];
  excluded: ParlayTriggerExclusion[];
  maxBatchSize: number;
}

export interface ParlayTriggerPlanInput {
  eventIds: unknown[];
  data?: unknown;
  date?: string;
  now?: Date;
  maxBatchSize?: number;
}

const MAIN_MARKET_RE = /\b(?:ML|SPR|SPREAD|TOT|TOTAL|O\/U|OVER|UNDER|MONEYLINE)\b/i;
const AMERICAN_PRICE_RE = /(?:\(\s*[+-]?\d{2,4}\s*\)|[+-]\d{3,4}\b)/;
const DOSSIER_HEADER_RE = /^===\s*GAME DOSSIER:\s*(.+?)\s*===$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeEventId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Calendar date (YYYY-MM-DD) in America/Chicago for the parlay run. */
export function ctDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function isPricedMainMarketOption(text: string): boolean {
  return MAIN_MARKET_RE.test(text) && AMERICAN_PRICE_RE.test(text);
}

function hasRawPricedMainMarketLine(line: string): boolean {
  if (!line) return false;
  if (!AMERICAN_PRICE_RE.test(line)) return false;
  if (/\b(?:rows|options)\s*[:=]/i.test(line)) {
    const segment = line.replace(/^.*?\b(?:rows|options)\s*[:=]\s*/i, '');
    return segment
      .split(/[,;]\s*(?=R\d+|[A-Z]{2,})/)
      .some((item) => isPricedMainMarketOption(item));
  }
  return MAIN_MARKET_RE.test(line);
}

function compactLineByEventId(data: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of data.split(/\r?\n/)) {
    const match = rawLine.match(/\bevent_id=([^\s|]+)/i);
    if (!match?.[1]) continue;
    const key = match[1].trim().toLowerCase();
    if (key && !map.has(key)) map.set(key, rawLine);
  }
  return map;
}

function dossierBlocksByEventId(data: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let currentId: string | null = null;
  for (const rawLine of data.split(/\r?\n/)) {
    const line = rawLine.trim();
    const headerMatch = line.match(DOSSIER_HEADER_RE);
    if (headerMatch?.[1]) {
      currentId = headerMatch[1].trim().toLowerCase();
      map.set(currentId, []);
      continue;
    }
    if (/^===\s*.+?\s*===$/.test(line)) {
      currentId = null;
      continue;
    }
    if (currentId) map.get(currentId)?.push(rawLine);
  }
  return map;
}

function hasUsableDossierMarket(block: string[] | undefined): boolean {
  if (!block || block.length === 0) return false;
  const marketLine = block.find((line) => /^\s*Market\s*:/i.test(line));
  if (!marketLine) return false;
  return MAIN_MARKET_RE.test(marketLine) && AMERICAN_PRICE_RE.test(marketLine);
}

function hasPricedMainMarket(
  header: GameHeader | undefined,
  rawLine: string | undefined,
  dossierBlock: string[] | undefined
): boolean {
  if (header || rawLine) {
    if (header?.options?.some((option) => isPricedMainMarketOption(option.text))) return true;
    return Boolean(rawLine && hasRawPricedMainMarketLine(rawLine));
  }
  return hasUsableDossierMarket(dossierBlock);
}

interface SnapshotSection {
  headerLine: string | null;
  title: string;
  lines: string[];
}

function splitSnapshotSections(data: string): SnapshotSection[] {
  const sections: SnapshotSection[] = [];
  let current: SnapshotSection = { headerLine: null, title: '', lines: [] };
  for (const line of data.split(/\r?\n/)) {
    const match = line.trim().match(/^===\s*(.+?)\s*===$/);
    if (match) {
      if (current.headerLine !== null || current.lines.some((l) => l.trim())) {
        sections.push(current);
      }
      current = { headerLine: line, title: (match[1] || '').trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.headerLine !== null || current.lines.some((l) => l.trim())) {
    sections.push(current);
  }
  return sections;
}

function renderSection(section: SnapshotSection, bodyLines: string[]): string {
  const all = section.headerLine ? [section.headerLine, ...bodyLines] : bodyLines;
  return all.join('\n');
}

function sectionReferencesEvent(lines: string[], eventIdsLower: Set<string>): string | null {
  for (const eventId of eventIdsLower) {
    const escaped = eventId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^a-z0-9_-])${escaped}([^a-z0-9_-]|$)`, 'i');
    if (lines.some((line) => re.test(line))) return eventId;
  }
  return null;
}

function filterCompactSection(section: SnapshotSection, keep: Set<string>): string {
  const kept: string[] = [];
  let currentKeep: boolean | null = null;
  for (const line of section.lines) {
    const idMatch = line.match(/\bevent_id=([^\s|]+)/i);
    if (idMatch?.[1]) {
      currentKeep = keep.has(idMatch[1].trim().toLowerCase());
      if (currentKeep) kept.push(line);
      continue;
    }
    if (currentKeep === false) continue;
    kept.push(line);
  }
  return renderSection(section, kept);
}

function filterMatchupSection(section: SnapshotSection, keep: Set<string>, allIds: Set<string>): string {
  const blocks: Array<{ lines: string[]; separator: boolean }> = [];
  let current: string[] = [];
  for (const line of section.lines) {
    if (/^\s*---\s*$/.test(line)) {
      blocks.push({ lines: current, separator: false });
      current = [];
      blocks.push({ lines: [line], separator: true });
    } else {
      current.push(line);
    }
  }
  blocks.push({ lines: current, separator: false });

  const keptBlocks = blocks.filter((block) => {
    if (block.separator) return true;
    const referenced = sectionReferencesEvent(block.lines, allIds);
    if (!referenced) return true;
    return keep.has(referenced);
  });
  const body = keptBlocks.flatMap((block) => block.lines);
  return renderSection(section, body);
}

function filterInjurySection(section: SnapshotSection, keep: Set<string>): string {
  const kept: string[] = [];
  let currentKeep = true;
  for (const line of section.lines) {
    const prefix = line.match(/^\s*\[([^\]]+)\]/);
    if (prefix?.[1]) {
      currentKeep = keep.has(prefix[1].trim().toLowerCase());
      if (currentKeep) kept.push(line);
      continue;
    }
    if (!line.trim()) {
      kept.push(line);
      continue;
    }
    if (currentKeep) kept.push(line);
  }
  return renderSection(section, kept);
}

/**
 * Keeps every non-event section and the full context block of each selected
 * event. Context text for a selected event is copied verbatim (never trimmed).
 * Unrecognized formats return the original data unchanged.
 */
export function sliceSnapshotDataForEvents(data: string, eventIds: string[]): string {
  if (!data || !/^===\s*.+?\s*===$/m.test(data)) return data;
  const keep = new Set(eventIds.map((id) => id.trim().toLowerCase()).filter(Boolean));
  const sections = splitSnapshotSections(data);
  const allIds = new Set<string>();
  for (const section of sections) {
    const dossierMatch = section.title.match(/^GAME DOSSIER:\s*(.+)$/i);
    if (dossierMatch?.[1]) allIds.add(dossierMatch[1].trim().toLowerCase());
    if (/^COMPACT SLATE$/i.test(section.title)) {
      for (const line of section.lines) {
        const match = line.match(/\bevent_id=([^\s|]+)/i);
        if (match?.[1]) allIds.add(match[1].trim().toLowerCase());
      }
    }
  }

  const rendered: string[] = [];
  for (const section of sections) {
    const title = section.title.toUpperCase();
    if (title === 'COMPACT SLATE') {
      rendered.push(filterCompactSection(section, keep));
      continue;
    }
    if (title.startsWith('GAME DOSSIER:')) {
      const id = title.slice('GAME DOSSIER:'.length).trim().toLowerCase();
      if (keep.has(id)) rendered.push(renderSection(section, section.lines));
      continue;
    }
    if (title.startsWith('MATCHUP & ENVIRONMENTAL INTEL')) {
      rendered.push(filterMatchupSection(section, keep, allIds));
      continue;
    }
    if (title.startsWith('CRITICAL INJURIES & SCRATCHES')) {
      rendered.push(filterInjurySection(section, keep));
      continue;
    }
    rendered.push(renderSection(section, section.lines));
  }
  return rendered.join('\n');
}

export function planParlayTriggerBatches(input: ParlayTriggerPlanInput): ParlayTriggerPlan {
  const maxBatchSize = Math.max(
    1,
    Math.min(
      MAX_SLATE_EVENTS,
      Number.isFinite(input.maxBatchSize) ? Math.floor(Number(input.maxBatchSize)) : MAX_SLATE_EVENTS
    )
  );
  const now = input.now instanceof Date && Number.isFinite(input.now.getTime()) ? input.now : new Date();
  const slateDate = isValidDate(input.date) ? input.date : ctDateString(now);
  const data = typeof input.data === 'string' ? input.data : '';
  const headers = data ? parseGameHeaders(data, undefined) : [];
  const headersByEventId = new Map<string, GameHeader>();
  for (const header of headers) {
    const key = normalizeEventId(header.eventId).toLowerCase();
    if (key && !headersByEventId.has(key)) headersByEventId.set(key, header);
  }
  const rawLines = compactLineByEventId(data);
  const dossiers = dossierBlocksByEventId(data);
  const allIds = new Set<string>([
    ...headersByEventId.keys(),
    ...rawLines.keys(),
    ...dossiers.keys()
  ]);

  const rawEventIds = Array.isArray(input.eventIds) ? input.eventIds : [];
  const excluded: ParlayTriggerExclusion[] = [];
  const eligibleEventIds: string[] = [];
  const seen = new Set<string>();

  for (const rawId of rawEventIds) {
    const eventId = normalizeEventId(rawId);
    if (!eventId) {
      excluded.push({ eventId: String(rawId ?? ''), rule: 'invalid_event_id' });
      continue;
    }
    const key = eventId.toLowerCase();
    if (seen.has(key)) {
      excluded.push({
        eventId,
        rule: 'duplicate_event_id',
        detail: 'first occurrence handled once'
      });
      continue;
    }
    seen.add(key);

    const header = headersByEventId.get(key);
    const rawLine = rawLines.get(key);
    const dossier = dossiers.get(key);
    if (!header && !rawLine && !dossier) {
      excluded.push({
        eventId,
        rule: 'missing_slate_context',
        detail: 'no compact slate header or game dossier'
      });
      continue;
    }

    const commenceRaw = header?.commence?.trim();
    if (commenceRaw) {
      const commenceMs = Date.parse(commenceRaw);
      if (Number.isFinite(commenceMs)) {
        const commenceAt = new Date(commenceMs);
        if (commenceMs <= now.getTime()) {
          excluded.push({
            eventId,
            rule: 'event_already_started',
            detail: commenceAt.toISOString()
          });
          continue;
        }
        if (ctDateString(commenceAt) !== slateDate) {
          excluded.push({
            eventId,
            rule: 'not_today_ct',
            detail: `commence ${ctDateString(commenceAt)} != slate ${slateDate}`
          });
          continue;
        }
      }
    }

    if (!hasPricedMainMarket(header, rawLine, dossier)) {
      excluded.push({
        eventId,
        rule: 'no_priced_main_market_option',
        detail: 'no priced ML/SPR/TOT option on slate or dossier market'
      });
      continue;
    }

    eligibleEventIds.push(eventId);
  }

  const batches: ParlayTriggerBatch[] = [];
  for (let offset = 0; offset < eligibleEventIds.length; offset += maxBatchSize) {
    const batchIds = eligibleEventIds.slice(offset, offset + maxBatchSize);
    batches.push({
      index: batches.length,
      eventIds: batchIds,
      data: data ? sliceSnapshotDataForEvents(data, batchIds) : data
    });
  }

  return {
    inputCount: rawEventIds.length,
    uniqueEventCount: allIds.size > 0 ? seen.size : new Set(rawEventIds.map(normalizeEventId).filter(Boolean)).size,
    eligibleEventIds,
    batches,
    excluded,
    maxBatchSize
  };
}

/** Logs the batch plan and the complete named exclusion list for the run. */
export function logParlayTriggerPlan(
  plan: ParlayTriggerPlan,
  logger: (message: string, detail: string) => void = (message, detail) => console.info(message, detail)
): void {
  logger(
    '[ParlayTriggerPlan]',
    JSON.stringify({
      inputCount: plan.inputCount,
      uniqueEventCount: plan.uniqueEventCount,
      eligibleCount: plan.eligibleEventIds.length,
      maxBatchSize: plan.maxBatchSize,
      batchCount: plan.batches.length,
      batchEventIds: plan.batches.map((batch) => batch.eventIds),
      excluded: plan.excluded
    })
  );
}
