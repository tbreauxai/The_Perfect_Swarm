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

export function isMissingInjurySummary(text: unknown): boolean {
  return MISSING_INJURY_SUMMARY_RE.test(String(text ?? '').replace(/\s+/g, ' ').trim());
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
  if (!raw || isMissingInjurySummary(raw)) {
    const reason = /no injury report available/i.test(raw)
      ? 'feed_reported_no_injury_report'
      : /no injuries reported|none reported/i.test(raw)
        ? 'feed_reported_no_injuries'
        : /no significant roster deltas/i.test(raw)
          ? 'feed_reported_no_injury_rows'
          : fallbackReason;
    return { text: formatInjuryUnknown(reason), state: 'unknown', reason };
  }
  if (isInjuryUnknownOrUnavailable(raw)) {
    const reason = extractInjuryUnknownReason(raw, fallbackReason);
    const text = /Injury\s*status\s*:\s*unknown/i.test(raw) ? raw : `${formatInjuryUnknown(reason)} | ${raw}`;
    return { text, state: 'unknown', reason };
  }
  return { text: raw, state: 'available' };
}
