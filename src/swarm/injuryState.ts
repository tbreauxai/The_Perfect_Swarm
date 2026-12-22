/**
 * Explicit injury-read state helpers.
 *
 * Missing, empty, or failed injury reads are unknown, never "no injuries".
 * Every prompt/dossier path uses these helpers so silence cannot be read as health.
 */

export type InjuryDataState = 'available' | 'unknown' | 'unavailable';

export const INJURY_STATUS_UNKNOWN_PREFIX = 'Injury status: unknown';

export function cleanInjuryReason(reason: unknown, fallback = 'injury data unavailable'): string {
  const text = String(reason ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

export function formatInjuryUnknown(reason?: unknown): string {
  return `${INJURY_STATUS_UNKNOWN_PREFIX} (reason: ${cleanInjuryReason(reason)}; injury data unavailable — do not treat as healthy).`;
}

export function isInjuryUnknownOrUnavailable(text: unknown): boolean {
  return /Injury\s*status\s*:\s*unknown|Injury\s*data\s*unavailable|Health\s*Balance\s*:\s*unavailable|Error\s+fetching\s+injury(?:\s*\/\s*roster)?\s+delta/i.test(
    String(text ?? ''),
  );
}

export function extractInjuryUnknownReason(text: unknown, fallback = 'injury data unavailable'): string {
  const match = String(text ?? '').match(/reason:\s*([^;)|]+)/i);
  return cleanInjuryReason(match?.[1], fallback);
}

const MISSING_INJURY_SUMMARY_RE =
  /^(?:none|n\/a|na|not available|no data|missing|unknown|unavailable|no injuries reported\.?|no injury report available\.?|none reported\.?|no significant roster deltas or injury tags reported\.?)$/i;
const INJURY_STATUS_TAG_RE =
  /\b(?:OUT|DOUBTFUL|QUESTIONABLE|PROBABLE|IR|INJURED\s+RESERVE|SUSPENDED|GTD|GAME[-\s]?TIME\s+DECISION|DAY[-\s]?TO[-\s]?DAY)\b/i;

function injuryCountValues(text: string): number[] {
  const counts: number[] = [];
  const patterns = [
    /\b(\d+)\s*(?:OUT|Q|QUESTIONABLE|DOUBTFUL|PROBABLE)\b/gi,
    /\b(\d+)\s*O\s*(\d+)\s*Q\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      for (const group of match.slice(1)) {
        if (group === undefined) continue;
        const value = Number(group);
        if (Number.isFinite(value)) counts.push(value);
      }
    }
  }
  return counts;
}

function hasPositiveInjuryEvidence(text: string): boolean {
  const counts = injuryCountValues(text);
  if (counts.some((value) => value > 0)) return true;
  const withoutCounts = text
    .replace(/\b\d+\s*(?:OUT|Q|QUESTIONABLE|DOUBTFUL|PROBABLE)\b/gi, ' ')
    .replace(/\b\d+\s*O\s*\d+\s*Q\b/gi, ' ');
  return INJURY_STATUS_TAG_RE.test(withoutCounts);
}

function hasZeroInjuryCounts(text: string): boolean {
  const counts = injuryCountValues(text);
  return counts.length > 0 && counts.every((value) => value === 0);
}

function missingInjuryReason(
  raw: string,
  fallbackReason = 'feed_reported_no_injuries',
): string | null {
  const body = raw.replace(/^Injuries\s*:\s*/i, '').trim();
  if (!body) return fallbackReason;
  if (MISSING_INJURY_SUMMARY_RE.test(body)) {
    if (/no injury report available/i.test(body)) return 'feed_reported_no_injury_report';
    if (/no injuries reported|none reported/i.test(body)) return 'feed_reported_no_injuries';
    if (/no significant roster deltas/i.test(body)) return 'feed_reported_no_injury_rows';
    return fallbackReason;
  }
  if (hasPositiveInjuryEvidence(body)) return null;
  if (/no injury report available/i.test(body)) return 'feed_reported_no_injury_report';
  if (/\b(?:no injuries reported|none reported)\b/i.test(body)) return 'feed_reported_no_injuries';
  if (/no significant roster deltas/i.test(body)) return 'feed_reported_no_injury_rows';
  if (hasZeroInjuryCounts(body)) return 'feed_reported_zero_injury_counts';
  const segments = body.split(/\s*\|\s*/).filter(Boolean);
  const metadataOnly = segments.length > 0 && segments.every((segment) =>
    /^(?:Summary\s*:.*|Health\s*Balance\s*:.*|(?:[A-Za-z0-9 .'-]+:\s*)?None reported\.?)$/i.test(segment.trim()),
  );
  if (metadataOnly) return 'feed_reported_no_injury_rows';
  return null;
}

export function isMissingInjurySummary(text: unknown): boolean {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return true;
  return missingInjuryReason(raw) !== null;
}

export interface NormalizedInjurySummary {
  text: string;
  state: InjuryDataState;
  reason?: string;
}

/**
 * Normalizes an injury summary/field into an explicit state.
 * - Present injury payloads are returned whole (no trimming).
 * - Missing/empty/error/default placeholders become "Injury status: unknown" with a reason.
 * - Existing unavailable summaries gain the explicit unknown label if absent.
 */
export function normalizeInjurySummary(
  value: unknown,
  fallbackReason = 'injury data unavailable',
): NormalizedInjurySummary {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    return { text: formatInjuryUnknown(fallbackReason), state: 'unknown', reason: fallbackReason };
  }
  const missingReason = missingInjuryReason(raw, fallbackReason);
  if (missingReason) {
    return { text: formatInjuryUnknown(missingReason), state: 'unknown', reason: missingReason };
  }
  if (isInjuryUnknownOrUnavailable(raw)) {
    const reason = extractInjuryUnknownReason(raw, fallbackReason);
    const text = /Injury\s*status\s*:\s*unknown/i.test(raw) ? raw : `${formatInjuryUnknown(reason)} | ${raw}`;
    return { text, state: 'unknown', reason };
  }
  return { text: raw, state: 'available' };
}
