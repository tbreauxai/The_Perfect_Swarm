/**
 * S4b: morning slate lesson retrieval flag. Default off.
 * Same env-value rule as the other feature flags: on only for exactly "1" or "true".
 */
export function isMorningMemoryRetrievalEnabled(
  env?: Record<string, string | undefined>
): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const value = String(e?.MORNING_MEMORY_RETRIEVAL ?? '')
    .trim()
    .toLowerCase();
  return value === '1' || value === 'true';
}
