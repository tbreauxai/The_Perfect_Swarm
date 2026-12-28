import { parseGameHeaders, type GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import {
  computeOutCountDiff,
  formatCompactDossierRows,
  getDossierEntryGaps,
  type UnifiedGameDossierEntry,
} from '../../src/swarm/engine/unifiedDossier.ts';
import { extractFundamentalsGapNotes } from './snapshotContext.ts';
import { normalizeInjurySummary } from '../../src/swarm/injuryState.ts';

/**
 * Parses the dossier sections embedded in a DuelOdds shadow snapshot into
 * UnifiedGameDossierEntry objects so buildBlackboard renders the same
 * fundamentals, injuries, market movement, venue, and "as of" stamp to the
 * Critic and Manager that the analyst Snapshot Context already carries.
 */

interface SnapshotSection {
  header: string;
  lines: string[];
}

interface IntelBlock {
  eventId?: string;
  matchup?: string;
  sport?: string;
  formLines: string[];
  h2hLine?: string;
  venue?: string;
  weather?: string;
}

interface DossierBlock {
  eventId?: string;
  fields: Map<string, string>;
  asOf?: string;
}

const EVENT_ID_TOKEN_RX = /^[a-z][a-z0-9_-]*-\d+$/i;
const EVENT_ID_SCAN_RX = /\b([a-z][a-z0-9_-]*-\d+)\b/i;

function splitSnapshotSections(data: string): SnapshotSection[] {
  const sections: SnapshotSection[] = [];
  let current: SnapshotSection | null = null;
  for (const rawLine of String(data || '').split(/\r?\n/)) {
    const headerMatch = rawLine.trim().match(/^===\s*(.+?)\s*===$/);
    if (headerMatch) {
      current = { header: headerMatch[1]!.trim(), lines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.lines.push(rawLine);
  }
  return sections;
}

function cleanField(value: unknown): string | undefined {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  if (/^(?:unavailable|n\/a|na|none|not available|no data|missing|unknown)$/i.test(text)) {
    return undefined;
  }
  return text;
}

function teamAbbreviations(name: string): string[] {
  const words = String(name || '')
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const abbrs = new Set<string>();
  const joined = words.join('');
  if (joined.length >= 2) abbrs.add(joined.slice(0, 3).toUpperCase());
  if (words.length > 1) {
    abbrs.add(words.map((word) => word[0]!.toUpperCase()).join(''));
  }
  if (words[0]!.length >= 2) abbrs.add(words[0]!.slice(0, 3).toUpperCase());
  if (words.length > 1 && words[words.length - 1]!.length >= 3) {
    abbrs.add(words[words.length - 1]!.slice(0, 3).toUpperCase());
  }
  return Array.from(abbrs).filter((abbr) => abbr.length >= 2);
}

function headerTeamMatchScore(header: GameHeader | undefined, text: string): number {
  if (!header || !text) return 0;
  const haystack = text.toLowerCase();
  let score = 0;
  for (const team of [header.away, header.home]) {
    if (!team) continue;
    if (haystack.includes(team.toLowerCase())) score += 4;
    for (const abbr of teamAbbreviations(team)) {
      const rx = new RegExp(`(^|[^a-z0-9])${abbr}([^a-z0-9]|$)`, 'i');
      if (rx.test(text)) score += 2;
    }
  }
  return score;
}

function resolveEventIdFromText(
  text: string,
  headers: GameHeader[],
  options?: { allowUniqueFallback?: boolean }
): string | undefined {
  const token = text.match(EVENT_ID_SCAN_RX)?.[1];
  if (token && headers.some((header) => header.eventId.toLowerCase() === token.toLowerCase())) {
    return headers.find((header) => header.eventId.toLowerCase() === token.toLowerCase())!.eventId;
  }
  if (token && EVENT_ID_TOKEN_RX.test(token) && headers.length === 0) {
    return token;
  }
  let best: { eventId: string; score: number } | undefined;
  let ties = 0;
  for (const header of headers) {
    const score = headerTeamMatchScore(header, text);
    if (score <= 0) continue;
    if (!best || score > best.score) {
      best = { eventId: header.eventId, score };
      ties = 1;
    } else if (score === best.score) {
      ties += 1;
    }
  }
  if (best && ties === 1) return best.eventId;
  if (options?.allowUniqueFallback && headers.length === 1) return headers[0]!.eventId;
  return token;
}

function parseMatchupLine(line: string): { matchup?: string; eventId?: string; sport?: string } {
  const match = line.match(/^Matchup:\s*(.+?)(?:\s*\[([^\]]+)\])?\s*$/i);
  if (!match) return {};
  const matchup = match[1]?.trim();
  const bracket = match[2];
  if (bracket) {
    const parts = bracket.split(',').map((part) => part.trim()).filter(Boolean);
    const eventId = parts.find((part) => EVENT_ID_TOKEN_RX.test(part));
    const sport = parts.find((part) => !EVENT_ID_TOKEN_RX.test(part) && /^[a-z][a-z0-9_]*$/i.test(part));
    return {
      ...(matchup ? { matchup } : {}),
      ...(eventId ? { eventId } : {}),
      ...(sport ? { sport } : {}),
    };
  }
  const eventId = line.match(EVENT_ID_SCAN_RX)?.[1];
  return {
    ...(matchup ? { matchup } : {}),
    ...(eventId ? { eventId } : {}),
  };
}

function parseIntelBlocks(lines: string[]): IntelBlock[] {
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^\s*---+\s*$/.test(line)) {
      if (current.some((item) => item.trim())) blocks.push(current);
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.some((item) => item.trim())) blocks.push(current);

  return blocks.map((blockLines) => {
    const block: IntelBlock = { formLines: [] };
    for (const rawLine of blockLines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^Matchup:/i.test(line)) {
        const parsed = parseMatchupLine(line);
        block.matchup = parsed.matchup;
        block.eventId = parsed.eventId;
        block.sport = parsed.sport;
      } else if (/^(?:Home|Away|Neutral|Site unknown)\s*(?:\([^)]*\))?\s*:\s*(?:W-L|PF\/PA|Net\s+Margin|Season|\d+-\d+)/i.test(line)) {
        block.formLines.push(line);
      } else if (/^H2H\b.*:/i.test(line)) {
        block.h2hLine = line;
      } else if (/^Venue:/i.test(line)) {
        block.venue = cleanField(line.replace(/^Venue:\s*/i, ''));
      } else if (/^Weather:/i.test(line)) {
        block.weather = cleanField(line.replace(/^Weather:\s*/i, ''));
      }
    }
    return block;
  });
}

function extractMarketAsOfText(text: string): string | undefined {
  const joined = String(text || '').replace(/\s+/g, ' ').trim();
  if (!joined) return undefined;
  const arrowIndex = joined.search(/->\s*Current\s*:/i);
  const currentText = arrowIndex >= 0 ? joined.slice(arrowIndex) : joined;
  const matches = Array.from(currentText.matchAll(/\bas of\s+([^|\n]+?)(?=\s*(?:\||->|\n|$))/gi));
  const value = cleanField(matches[matches.length - 1]?.[1] || '');
  return value || undefined;
}

function parseDossierBlock(header: string, lines: string[]): DossierBlock {
  const block: DossierBlock = { fields: new Map() };
  const headerEventId = header.replace(/^GAME DOSSIER\s*:?\s*/i, '').trim();
  if (EVENT_ID_TOKEN_RX.test(headerEventId)) block.eventId = headerEventId;

  let currentField: string | undefined;
  const fieldRx = /^(Rows|Neutral site|Site type|Venue|Fundamentals|Injuries|Market|Weather|Gaps)\s*:\s*(.*)$/i;
  const metadataRx = /^(?:Odds freshness|Site|Ratings|As of|Odds age|Line history)\s*:/i;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const fieldMatch = line.match(fieldRx);
    if (fieldMatch) {
      currentField = fieldMatch[1]!.toLowerCase();
      block.fields.set(currentField, fieldMatch[2]!.trim());
      continue;
    }
    if (/^as of\s+/i.test(line) && !block.asOf) {
      block.asOf = extractMarketAsOfText(line);
      continue;
    }
    if (metadataRx.test(line)) continue;
    if (currentField) {
      const existing = block.fields.get(currentField) || '';
      block.fields.set(currentField, `${existing} ${line}`.trim());
    }
  }
  const body = lines.join('\n');
  if (!block.eventId) {
    const eventLine = body.match(/(?:event_id|eventId|event|id)\s*[:=]\s*([a-z][a-z0-9_-]*-\d+)/i);
    if (eventLine?.[1]) block.eventId = eventLine[1];
  }
  const market = block.fields.get('market') || '';
  if (!block.asOf) {
    block.asOf = extractMarketAsOfText(market) || extractMarketAsOfText(body) || undefined;
  }
  return block;
}

/**
 * Normalizes a raw snapshot market line so the shared tight dossier formatter
 * keeps the current prices. DuelOdds emits the price legs as bare ML/SPR/TOT
 * segments; the compact formatter only reads a segment labelled Current/Open/
 * Spread/Line. Prefixing the first odds segment with "Current:" keeps the
 * existing data intact without changing any facts.
 */
function normalizeMarketText(raw: string | undefined): string | undefined {
  const cleaned = cleanField(raw);
  if (!cleaned) return undefined;
  const segments = cleaned.split(/\s*\|\s*/).map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 0) return undefined;
  const hasPriceLabel = segments.some(
    (segment) =>
      /^(?:Open|Spread|Current|Line):/i.test(segment) ||
      /\b(?:Open|Current|Spread|Line)\s*:.*[+-]?\d/i.test(segment)
  );
  if (!hasPriceLabel && /^(?:ML|SPR|TOT|Moneyline|Spread|Total)\b/i.test(segments[0]!)) {
    segments[0] = `Current: ${segments[0]}`;
  }
  return segments.join(' | ');
}

function composeIntelFundamentals(block?: IntelBlock): string | undefined {
  if (!block) return undefined;
  const parts = [...block.formLines, ...(block.h2hLine ? [block.h2hLine] : [])];
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

function netMarginGapFromFundamentals(fundamentals: string): number {
  const margins = Array.from(
    fundamentals.matchAll(/Net\s*Margin\s*:?\s*([+-]?\d+(?:\.\d+)?)/gi),
    (match) => Number(match[1])
  ).filter((value) => Number.isFinite(value));
  if (margins.length < 2) return 0;
  return Math.abs(margins[0]! - margins[1]!);
}

function buildEntry(params: {
  eventId: string;
  header?: GameHeader;
  intel?: IntelBlock;
  dossier?: DossierBlock;
  injuriesLine?: string;
}): UnifiedGameDossierEntry {
  const { eventId, header, intel, dossier, injuriesLine } = params;
  const fields = dossier?.fields;
  const rows = cleanField(fields?.get('rows')) || (header ? formatCompactDossierRows(header) : undefined);
  const fundamentals =
    cleanField(fields?.get('fundamentals')) ||
    composeIntelFundamentals(intel) ||
    'Unavailable';
  const injuryNormalized = normalizeInjurySummary(
    cleanField(fields?.get('injuries')) || cleanField(injuriesLine),
    'missing_injury_data: snapshot has no injury read for this game'
  );
  const injuries = injuryNormalized.text;
  const market = normalizeMarketText(fields?.get('market')) || 'Unavailable';
  const weather = cleanField(fields?.get('weather')) || intel?.weather;
  const venue = cleanField(fields?.get('venue')) || intel?.venue;
  const asOf =
    cleanField(dossier?.asOf) ||
    extractMarketAsOfText(market) ||
    undefined;
  const gapNotes = fundamentals === 'Unavailable' ? [] : extractFundamentalsGapNotes(fundamentals);
  const matchup = header
    ? `${header.away} @ ${header.home}`
    : intel?.matchup || eventId;
  const sport = header?.sport || intel?.sport || '';
  const entry: UnifiedGameDossierEntry = {
    eventId,
    matchup,
    sport,
    ...(rows ? { rows } : {}),
    fundamentals,
    injuries,
    injuryStatus: injuryNormalized.state,
    ...(injuryNormalized.reason ? { injuryStatusReason: injuryNormalized.reason } : {}),
    market,
    ...(weather ? { weather } : {}),
    ...(venue ? { venue } : {}),
    ...(asOf ? { asOf } : {}),
    ...(gapNotes.length > 0 ? { gapNotes } : {}),
    hasDirectionalSteam: /Steam:\s*(?!neutral\b|N\/A\b)/i.test(market),
    outCountDiff: /Health\s*Balance:\s*uncertain_questionable\b/i.test(injuries)
      ? 0
      : computeOutCountDiff(injuries),
    netMarginGap: /^Unavailable$/i.test(fundamentals) ? 0 : netMarginGapFromFundamentals(fundamentals),
  };
  entry.dataGaps = getDossierEntryGaps(entry);
  return entry;
}

export function parseSnapshotUnifiedDossier(data: string): UnifiedGameDossierEntry[] {
  const headers = parseGameHeaders(data);
  const headerById = new Map(headers.map((header) => [header.eventId.toLowerCase(), header]));
  const intelByEvent = new Map<string, IntelBlock>();
  const injuriesByEvent = new Map<string, string[]>();
  const dossierByEvent = new Map<string, DossierBlock>();

  const sections = splitSnapshotSections(data);
  for (const section of sections) {
    const header = section.header.trim();
    if (/^MATCHUP\s*&\s*ENVIRONMENTAL INTEL$/i.test(header)) {
      for (const block of parseIntelBlocks(section.lines)) {
        let eventId = block.eventId;
        if (eventId && !headerById.has(eventId.toLowerCase()) && headers.length > 0) {
          const matched = headers.find((h) => h.eventId.toLowerCase() === eventId!.toLowerCase());
          eventId = matched?.eventId || eventId;
        }
        if (!eventId) {
          eventId = resolveEventIdFromText([block.matchup || '', ...block.formLines].join(' '), headers);
        }
        if (!eventId) continue;
        const resolved = headerById.get(eventId.toLowerCase())?.eventId || eventId;
        intelByEvent.set(resolved, block);
      }
      continue;
    }

    if (/^CRITICAL INJURIES\s*&\s*SCRATCHES$/i.test(header)) {
      for (const rawLine of section.lines) {
        const line = rawLine.trim();
        if (!line || /^---+\s*$/.test(line)) continue;
        const bracket = line.match(/^\[([^\]]+)\]\s*(.+)$/);
        let eventId: string | undefined;
        let detail = line;
        if (bracket) {
          const rawId = bracket[1]!.trim();
          eventId = headerById.get(rawId.toLowerCase())?.eventId || (EVENT_ID_TOKEN_RX.test(rawId) ? rawId : undefined);
          detail = bracket[2]!.trim();
        }
        if (!eventId) {
          const colonId = line.match(/^([a-z][a-z0-9_-]*-\d+)\s*[:|-]\s*(.+)$/i);
          if (colonId) {
            eventId = headerById.get(colonId[1]!.toLowerCase())?.eventId || colonId[1]!;
            detail = colonId[2]!.trim();
          }
        }
        if (!eventId) {
          eventId = resolveEventIdFromText(line, headers, { allowUniqueFallback: headers.length === 1 });
        }
        if (!eventId) continue;
        const resolved = headerById.get(eventId.toLowerCase())?.eventId || eventId;
        const existing = injuriesByEvent.get(resolved) || [];
        existing.push(detail);
        injuriesByEvent.set(resolved, existing);
      }
      continue;
    }

    if (/^GAME DOSSIER\b/i.test(header)) {
      const block = parseDossierBlock(header, section.lines);
      let eventId = block.eventId;
      if (!eventId) {
        eventId = resolveEventIdFromText(section.lines.join(' '), headers, { allowUniqueFallback: headers.length === 1 });
      }
      if (!eventId) continue;
      const resolved = headerById.get(eventId.toLowerCase())?.eventId || eventId;
      block.eventId = resolved;
      dossierByEvent.set(resolved, block);
    }
  }

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const pushId = (eventId: string | undefined) => {
    if (!eventId) return;
    const key = eventId.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    orderedIds.push(eventId);
  };
  for (const header of headers) pushId(header.eventId);
  for (const eventId of dossierByEvent.keys()) pushId(eventId);
  for (const eventId of intelByEvent.keys()) pushId(eventId);
  for (const eventId of injuriesByEvent.keys()) pushId(eventId);

  return orderedIds.map((eventId) => {
    const header = headerById.get(eventId.toLowerCase());
    const resolvedId = header?.eventId || eventId;
    return buildEntry({
      eventId: resolvedId,
      header,
      intel: intelByEvent.get(resolvedId),
      dossier: dossierByEvent.get(resolvedId),
      injuriesLine: injuriesByEvent.get(resolvedId)?.join(' | '),
    });
  });
}
