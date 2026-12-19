import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import type { ShadowSnapshot } from './adapter.ts';

export interface ShadowSnapshotContextResult {
  ok: boolean;
  reason: string | null;
  missingEventIds: string[];
  contextSections: string[];
  dossierEventIds: string[];
}

const CONTEXT_SECTION_RE =
  /^(?:GAME DOSSIER:|MATCHUP & ENVIRONMENTAL INTEL\b|CRITICAL INJURIES & SCRATCHES\b|VERIFIED PUBLIC HISTORY CONTEXT\b|PASS-2 DELTA CONTEXT\b|EMPIRICAL WIN-PROBABILITY CALIBRATION\b|ACTIVE PORTFOLIO POSITIONS\b)/i;

const PLACEHOLDER_RE =
  /^(?:unavailable|n\/a|na|null|undefined|no data|missing|unknown|not available|not reported|error|failed|not fetched|tbd)(?:\b|$)/i;

const UNUSABLE_PILLAR_RE =
  /\b(?:unavailable|not available|no data|missing|unknown|not fetched)\b/i;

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

function isUsableDossierPillar(value: string | null): boolean {
  if (value === null) return false;
  const clean = value.replace(/^[:\s\-–—]+/, '').trim();
  if (!clean) return false;
  if (PLACEHOLDER_RE.test(clean)) return false;
  if (UNUSABLE_PILLAR_RE.test(clean)) return false;
  return true;
}

/**
 * Checks that a snapshot carries usable game context, not only compact board odds.
 * Normal full-board snapshots have context sections (matchup/injuries/history) without
 * per-event dossiers. Snapshots with GAME DOSSIER blocks must cover every event with
 * usable Fundamentals and Market pillars.
 */
export function validateShadowSnapshotContext(
  snapshot: Pick<ShadowSnapshot, 'data' | 'eventIds'>,
): ShadowSnapshotContextResult {
  const data = typeof snapshot.data === 'string' ? snapshot.data : '';
  const compactEventIds = parseGameHeaders(data, undefined)
    .map((header) => header.eventId)
    .filter(Boolean);
  const targetIds = Array.from(
    new Set([...(snapshot.eventIds ?? []), ...compactEventIds].map((id) => String(id).trim()).filter(Boolean)),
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
  ): ShadowSnapshotContextResult => ({
    ok,
    reason,
    missingEventIds,
    contextSections,
    dossierEventIds,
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
    const missing = targetIds.filter((eventId) => {
      const dossier = dossierSections.find(
        (section) => section.eventId.toLowerCase() === eventId.toLowerCase(),
      );
      if (!dossier) return true;
      const fundamentals = extractPillar(dossier.body, 'Fundamentals');
      const market = extractPillar(dossier.body, 'Market');
      if (!isUsableDossierPillar(fundamentals) || !isUsableDossierPillar(market)) return true;
      const gaps = extractPillar(dossier.body, 'Gaps');
      if (gaps && /\b(?:fundamentals|market)\b/i.test(gaps)) return true;
      return false;
    });
    if (missing.length > 0) return result(false, 'missing_event_dossiers', missing);
    return result(true, null);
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
