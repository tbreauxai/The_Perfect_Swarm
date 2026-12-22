import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import type { ShadowSnapshot } from './adapter.ts';

export interface ShadowSnapshotContextGap {
  eventId: string;
  gaps: string[];
}

export interface ShadowSnapshotContextResult {
  ok: boolean;
  reason: string | null;
  missingEventIds: string[];
  contextSections: string[];
  dossierEventIds: string[];
  dataGaps: ShadowSnapshotContextGap[];
}

const CONTEXT_SECTION_RE =
  /^(?:GAME DOSSIER:|MATCHUP & ENVIRONMENTAL INTEL\b|CRITICAL INJURIES & SCRATCHES\b|VERIFIED PUBLIC HISTORY CONTEXT\b|PASS-2 DELTA CONTEXT\b|EMPIRICAL WIN-PROBABILITY CALIBRATION\b|ACTIVE PORTFOLIO POSITIONS\b)/i;

const PLACEHOLDER_RE =
  /^(?:unavailable|n\/a|na|null|undefined|no data|missing|unknown|not available|not reported|error|failed|not fetched|tbd)(?:\b|$)/i;

const UNUSABLE_PILLAR_RE =
  /\b(?:unavailable|not available|no data|missing|unknown|not fetched)\b/i;

const FUNDAMENTALS_CORE_RE =
  /\bW-L\s*\d+-\d+|\bNet\s+Margin\s*:?\s*[+-]?\d|\bPF\/PA\b|\bL5\b/i;

const FUNDAMENTALS_FIELD_RE = /^([A-Za-z][A-Za-z0-9 /()+.-]{0,40}?)\s*:\s*(.+)$/;

const FUNDAMENTALS_SIDE_RE =
  /\b(Home|Away|Neutral|Site unknown)\s*(?:\(([^)]*)\))?\s*:/gi;

const H2H_MARKER_RE = /\bH2H\b(?:\s*\([^)]*\))?\s*:/gi;

const PROVIDER_ERROR_RE = /\bprovider_[a-z0-9_]+\b/i;

type FundamentalsSideLabel = 'Home' | 'Away' | 'Neutral' | 'Site unknown';

interface FundamentalsSide {
  label: FundamentalsSideLabel;
  abbr?: string;
  body: string;
  usable: boolean;
}

interface ParsedFundamentals {
  sides: FundamentalsSide[];
  h2h?: string;
  usableSideCount: number;
}

interface ParsedSnapshotSection {
  header: string;
  body: string[];
}

function parseSections(data: string): ParsedSnapshotSection[] {
  const sections: ParsedSnapshotSection[] = [];
  let current: ParsedSnapshotSection | null = null;
  for (const rawLine of data.split(/\r?\n/)) {
    const line = rawLine.trim();
    const headerMatch = line.match(/^===\s*(.+?)\s*===$/);
    if (headerMatch) {
      current = { header: (headerMatch[1] ?? '').trim(), body: [] };
      sections.push(current);
    } else if (current) {
      current.body.push(rawLine);
    }
  }
  return sections;
}

function extractPillar(lines: string[], label: string): string | null {
  const pattern = new RegExp(`^\\s*${label}\\s*:\\s*(.*)$`, 'i');
  for (const line of lines) {
    const match = line.match(pattern);
    if (match) return (match[1] ?? '').trim();
  }
  return null;
}

function isUnusableDataGapText(value: string): boolean {
  const clean = value.replace(/^[:\s\-–—]+/, '').trim();
  if (!clean) return true;
  if (PLACEHOLDER_RE.test(clean)) return true;
  if (UNUSABLE_PILLAR_RE.test(clean)) return true;
  if (PROVIDER_ERROR_RE.test(clean)) return true;
  return false;
}

function normalizeSideLabel(raw: string): FundamentalsSideLabel {
  const lower = raw.toLowerCase();
  if (lower === 'home') return 'Home';
  if (lower === 'away') return 'Away';
  if (lower === 'neutral') return 'Neutral';
  return 'Site unknown';
}

function cleanFundamentalsBody(rawBody: string): string {
  return rawBody
    .replace(/^[\s|:;\-–—]+/, '')
    .replace(/[\s|;,\-–—]+$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*\|\s*/g, ' | ')
    .trim();
}

interface FundamentalsFieldSegment {
  raw: string;
  label?: string;
  value?: string;
}

function splitFundamentalsSegments(body: string): FundamentalsFieldSegment[] {
  return body
    .split(/\s*\|\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((raw) => {
      const match = raw.match(FUNDAMENTALS_FIELD_RE);
      if (!match) return { raw };
      return { raw, label: match[1]!.trim(), value: match[2]!.trim() };
    });
}

function isUnknownFundamentalsSegment(segment: FundamentalsFieldSegment): boolean {
  if (segment.label && segment.value) return isUnusableDataGapText(segment.value);
  return isUnusableDataGapText(segment.raw);
}

/** Core fundamentals are present when a segment carries real form/margin stats. */
function isUsableSideFundamentals(body: string): boolean {
  const segments = splitFundamentalsSegments(body);
  return segments.some(
    (segment) => !isUnknownFundamentalsSegment(segment) && FUNDAMENTALS_CORE_RE.test(segment.raw),
  );
}

function extractUnknownFieldSegments(body: string): Array<{ label: string; value: string }> {
  return splitFundamentalsSegments(body).flatMap((segment) => {
    if (!segment.label || !segment.value) return [];
    if (!isUnusableDataGapText(segment.value)) return [];
    return [{ label: segment.label, value: segment.value }];
  });
}

function parseFundamentals(fundamentals: string | null): ParsedFundamentals {
  const text = String(fundamentals ?? '').trim();
  if (!text) return { sides: [], usableSideCount: 0 };

  const markers: Array<
    | {
        kind: 'side';
        label: FundamentalsSideLabel;
        abbr?: string;
        start: number;
        bodyStart: number;
      }
    | { kind: 'h2h'; start: number; bodyStart: number }
  > = [];

  for (const match of text.matchAll(FUNDAMENTALS_SIDE_RE)) {
    markers.push({
      kind: 'side',
      label: normalizeSideLabel(match[1] ?? 'Home'),
      ...(match[2] ? { abbr: match[2] } : {}),
      start: match.index ?? 0,
      bodyStart: (match.index ?? 0) + match[0].length,
    });
  }
  for (const match of text.matchAll(H2H_MARKER_RE)) {
    markers.push({
      kind: 'h2h',
      start: match.index ?? 0,
      bodyStart: (match.index ?? 0) + match[0].length,
    });
  }
  markers.sort((a, b) => a.start - b.start);

  const sides: FundamentalsSide[] = [];
  let h2h: string | undefined;
  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i]!;
    const nextStart = markers[i + 1]?.start ?? text.length;
    const body = cleanFundamentalsBody(text.slice(marker.bodyStart, nextStart));
    if (marker.kind === 'h2h') {
      if (body && h2h === undefined) h2h = body;
      continue;
    }
    sides.push({
      label: marker.label,
      ...(marker.abbr ? { abbr: marker.abbr } : {}),
      body,
      usable: isUsableSideFundamentals(body),
    });
  }
  return {
    sides,
    ...(h2h !== undefined ? { h2h } : {}),
    usableSideCount: sides.filter((side) => side.usable).length,
  };
}

function extractGapCause(body: string): string | undefined {
  const provider = body.match(PROVIDER_ERROR_RE)?.[0];
  if (provider) return provider.toLowerCase();
  const paren = body.match(/\(([^)]*)\)/)?.[1]?.trim();
  if (!paren) return undefined;
  const parts = paren
    .split(/[:;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const specific =
    parts.find(
      (part) => !/^(?:missing|unavailable|no data|provider|error|not available)$/i.test(part),
    ) ?? parts[parts.length - 1];
  return specific ? specific.replace(/\s+/g, '_').toLowerCase() : undefined;
}

function formatUnavailableGap(subject: string, body: string): string {
  const cause = extractGapCause(body);
  return cause ? `${subject}: unavailable (${cause})` : `${subject}: unavailable`;
}

function formatUnknownFieldGap(
  sideLabel: string | null,
  fieldLabel: string,
  body: string,
): string {
  const cause = extractGapCause(body);
  const subject = sideLabel ? `${sideLabel} ${fieldLabel}` : fieldLabel;
  return cause ? `${subject}: unknown (${cause})` : `${subject}: unknown`;
}

/**
 * Extracts per-side form and H2H unavailability notes from a Fundamentals
 * string so each seat sees the recorded gap instead of a missing event.
 */
export function extractFundamentalsGapNotes(
  fundamentals: string | null | undefined,
): string[] {
  const parsed = parseFundamentals(fundamentals ?? null);
  if (parsed.sides.length === 0) {
    if (!fundamentals) return [];
    if (!hasUsableFundamentals(fundamentals)) return ['Fundamentals: unavailable'];
    return extractUnknownFieldSegments(fundamentals).map((field) =>
      formatUnknownFieldGap(null, field.label, field.value),
    );
  }
  const notes: string[] = [];
  for (const side of parsed.sides) {
    if (!side.usable) {
      notes.push(formatUnavailableGap(`${side.label} form`, side.body));
      continue;
    }
    for (const field of extractUnknownFieldSegments(side.body)) {
      notes.push(formatUnknownFieldGap(side.label, field.label, field.value));
    }
  }
  if (parsed.h2h !== undefined && isUnusableDataGapText(parsed.h2h)) {
    notes.push(formatUnavailableGap('H2H', parsed.h2h));
  }
  return notes;
}

function isUsableDossierPillar(value: string | null): boolean {
  if (value === null) return false;
  const clean = value.replace(/^[:\s\-–—]+/, '').trim();
  if (!clean) return false;
  if (PLACEHOLDER_RE.test(clean)) return false;
  if (UNUSABLE_PILLAR_RE.test(clean)) return false;
  return true;
}

function hasUsableFundamentals(value: string | null): boolean {
  if (value === null) return false;
  const parsed = parseFundamentals(value);
  if (parsed.sides.length > 0) return parsed.usableSideCount > 0;
  return isUsableSideFundamentals(value);
}

function hasUsableMarketRow(value: string | null): boolean {
  if (value === null) return false;
  if (!isUsableDossierPillar(value)) return false;
  return /\b(?:ML|SPR|SPREAD|TOT|TOTAL|MONEYLINE|O\/U|OVER|UNDER|OPEN|CURRENT|LINE)\b|[+-]\d{2,4}/i.test(
    value,
  );
}

/**
 * Checks that a snapshot carries usable game context, not only compact board odds.
 * Normal full-board snapshots have context sections (matchup/injuries/history) without
 * per-event dossiers. Snapshots with GAME DOSSIER blocks must cover every event with
 * a usable Market row and at least one usable team side in Fundamentals. Per-side
 * form/H2H unavailability is recorded in dataGaps, not treated as a missing event.
 */
export function validateShadowSnapshotContext(
  snapshot: Pick<ShadowSnapshot, 'data' | 'eventIds'>,
): ShadowSnapshotContextResult {
  const data = typeof snapshot.data === 'string' ? snapshot.data : '';
  const compactEventIds = parseGameHeaders(data, undefined)
    .map((header) => header.eventId)
    .filter(Boolean);
  const targetIds = Array.from(
    new Set(
      [...(snapshot.eventIds ?? []), ...compactEventIds]
        .map((id) => String(id).trim())
        .filter(Boolean),
    ),
  );
  const sections = parseSections(data);
  const contextSections = sections
    .map((section) => section.header)
    .filter((header) => CONTEXT_SECTION_RE.test(header));
  const dossierSections = sections
    .filter((section) => /^GAME DOSSIER:/i.test(section.header))
    .map((section) => ({
      eventId: (section.header.match(/^GAME DOSSIER:\s*(.+)$/i)?.[1] ?? '').trim(),
      body: section.body,
    }))
    .filter((section) => Boolean(section.eventId));
  const dossierEventIds = dossierSections.map((section) => section.eventId);
  const result = (
    ok: boolean,
    reason: string | null,
    missingEventIds: string[] = [],
    dataGaps: ShadowSnapshotContextGap[] = [],
  ): ShadowSnapshotContextResult => ({
    ok,
    reason,
    missingEventIds,
    contextSections,
    dossierEventIds,
    dataGaps,
  });

  if (!data.trim()) return result(false, 'empty_data');
  if (contextSections.length === 0) {
    return result(
      false,
      /===\s*COMPACT SLATE\s*===/i.test(data) ? 'compact_slate_only' : 'no_context_sections',
    );
  }

  if (dossierSections.length > 0) {
    if (targetIds.length === 0) return result(false, 'no_event_ids');
    const dataGaps: ShadowSnapshotContextGap[] = [];
    const missing = targetIds.filter((eventId) => {
      const dossier = dossierSections.find(
        (section) => section.eventId.toLowerCase() === eventId.toLowerCase(),
      );
      if (!dossier) return true;
      const fundamentals = extractPillar(dossier.body, 'Fundamentals');
      const market = extractPillar(dossier.body, 'Market');
      const gaps = extractPillar(dossier.body, 'Gaps');
      const gapNotes = extractFundamentalsGapNotes(fundamentals);
      if (gapNotes.length > 0) {
        dataGaps.push({ eventId: dossier.eventId, gaps: gapNotes });
      }
      if (!hasUsableFundamentals(fundamentals) || !hasUsableMarketRow(market)) return true;
      if (gaps && /\bmarket\b/i.test(gaps)) return true;
      return false;
    });
    if (missing.length > 0) {
      return result(false, 'missing_event_dossiers', missing, dataGaps);
    }
    return result(true, null, [], dataGaps);
  }

  const hasContextBody = sections.some(
    (section) =>
      CONTEXT_SECTION_RE.test(section.header) &&
      section.body
        .map((line) => line.trim())
        .filter((line) => line && !/^-{3,}$/.test(line))
        .join('\n').length > 0,
  );
  if (!hasContextBody) return result(false, 'empty_context_sections');
  return result(true, null);
}

export function assertShadowSnapshotContextComplete(
  snapshot: Pick<ShadowSnapshot, 'data' | 'eventIds'>,
): void {
  const check = validateShadowSnapshotContext(snapshot);
  if (check.ok) return;
  const missing = check.missingEventIds;
  throw new Error(
    `incomplete snapshot: ${check.reason ?? 'missing event context'}${
      missing.length > 0
        ? ` (missing event context for: ${missing.slice(0, 5).join(', ')}${
            missing.length > 5 ? '…' : ''
          })`
        : ''
    }`,
  );
}
