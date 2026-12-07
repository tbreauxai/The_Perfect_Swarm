/**
 * Numeric and score grounding checks against successful tool evidence.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { escapeRegex, normalizeText, rxGroup } from './groundingRules.ts';

/**
 * Keeps only successful tool output lines, stripping error/timeout/not-fetched lines.
 */
export function extractSuccessfulEvidenceText(rawEvidence: string): string {
  if (!rawEvidence || typeof rawEvidence !== 'string') return '';
  const failedLineRegex =
    /^\s*(?:\[[^\]]+\]:?\s*)?Error(?:\s+fetching\b[^:\n]*)?:|^\s*\[Not Fetched\]:|^\s*\[TOOL_(?:ERROR|TIMEOUT):|\b(?:rpc_failed(?:_\d+)?|rpc_network_error|supabase_not_configured|invalid_game_id|unresolved_game_id|tool_error|status=failed|success\s*:\s*false|"success"\s*:\s*false)\b|\[tool evidence omitted:\s*over budget\]/i;
  const kept: string[] = [];
  for (const rawLine of rawEvidence.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (failedLineRegex.test(line)) continue;
    const cleaned = line
      .replace(/\|\s*\[Not Fetched\]:.*$/i, '')
      .replace(/\|\s*Error(?:\s+fetching\b[^:\n]*)?:.*$/i, '')
      .trim();
    if (cleaned) kept.push(cleaned);
  }
  return kept.join('\n');
}

export function buildCleanEvidenceForNumericCheck(successfulEvidence: string): string {
  if (!successfulEvidence) return '';
  return normalizeText(successfulEvidence)
    .replace(/event_id\s*=\s*[a-z0-9-]+/gi, ' ')
    .replace(/\b(?:nhl|nba|nfl|mlb|ncaab|ncaaf|wnba|epl|mls)-[a-z0-9-]+\b/gi, ' ')
    .replace(/\bR\d+\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?\b/g, ' ')
    .replace(/\b(?:W-L|L\d{1,2}|record|ATS)\s*:?\s*\d{1,3}\s*-\s*\d{1,3}(?:\s*-\s*\d{1,3})?\b/gi, ' ')
    .replace(/\b\d{1,3}\s*-\s*\d{1,3}(?:\s*-\s*\d{1,3})?\s*(?:L\d+|ATS|SU|record|last\s+\d+)\b/gi, ' ')
    .replace(/\bTotal\s*:\s*\d+(?:\.\d+)?\b/gi, ' ')
    .replace(/\(\s*[+-]\d{3,4}\s*\)/g, ' ')
    .replace(/\b(?:ml_home|ml_away)\s*(?:[:=]\s*|[A-Za-z.\s]{0,25}?)[+-]\d{3,4}\b/gi, ' ')
    .replace(/\b(?:spread|puckline|runline)\s*(?:[:=]?\s*[A-Za-z.\s]{0,20})?[+-]\d+(?:\.\d+)?\b/gi, ' ')
    .replace(/\b(?:team_id|player_id|game_id)\s*[:=]\s*["']?\d+["']?\b/gi, ' ')
    .replace(/\bconf(?:idence)?\s*:?\s*\d+(?:\.\d+)?%?\b/gi, ' ');
}

const STAT_CONTEXT_KEYWORD_REGEX =
  /(?:^|[^a-zA-Z0-9])(?:goals?|points?|pts|runs?|allowed|against|conceded|surrendered|scored|scoring|pf\/pa|pf\/g|pa\/g|gf\/g|rf\/g|ra\/g|pf|pa|ga|gf|ra|rf|gaa|ga\/g|ppg|oppg|opp_pts|last_game|score|team_score|opponent_score|home_score|away_score|h2h|boxscore|recent_scores)(?:$|[^a-zA-Z0-9])/i;

function numericExactVariants(valueStr: string): string[] {
  const trimmed = valueStr.trim();
  const variants = new Set<string>([trimmed]);
  if (/^\d+$/.test(trimmed)) {
    variants.add(`${trimmed}.0`);
  } else {
    const trailingZero = trimmed.match(/^(\d+)\.0+$/);
    if (trailingZero) {
      variants.add(rxGroup(trailingZero, 1));
      variants.add(`${rxGroup(trailingZero, 1)}.0`);
    }
  }
  return Array.from(variants);
}

export function isNumericStatGrounded(valueStr: string, cleanEvidence: string): boolean {
  if (!cleanEvidence) return false;
  const variants = numericExactVariants(valueStr);

  for (const variant of variants) {
    const escapedVal = escapeRegex(variant);
    const tokenRegex = new RegExp(`(?<![\\d.])${escapedVal}(?![\\d.])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = tokenRegex.exec(cleanEvidence)) !== null) {
      const start = Math.max(0, m.index - 45);
      const end = Math.min(cleanEvidence.length, m.index + variant.length + 45);
      const window = cleanEvidence.slice(start, end);
      if (STAT_CONTEXT_KEYWORD_REGEX.test(window)) {
        return true;
      }
    }
  }

  // Remaining score pairs (e.g. H2H: ANA vs COL 2-8 (L) — W-L records were stripped)
  const variantSet = new Set(variants);
  const scorePairRegex = /\b(\d{1,3})\s*-\s*(\d{1,3})\b/g;
  let m: RegExpExecArray | null;
  while ((m = scorePairRegex.exec(cleanEvidence)) !== null) {
    if (variantSet.has(rxGroup(m, 1)) || variantSet.has(rxGroup(m, 2))) return true;
  }

  // Slash average pairs (e.g. PF/PA 119.8 / 113.0 or 2.2 / 3.9)
  const slashPairRegex = /\b(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\b/g;
  while ((m = slashPairRegex.exec(cleanEvidence)) !== null) {
    if (variantSet.has(rxGroup(m, 1)) || variantSet.has(rxGroup(m, 2))) return true;
  }

  return false;
}

export function isScorePairGrounded(scoreA: string, scoreB: string, cleanEvidence: string): boolean {
  if (!cleanEvidence) return false;
  const aEsc = escapeRegex(scoreA);
  const bEsc = escapeRegex(scoreB);
  const directPair = new RegExp(`\\b(?:${aEsc}\\s*-\\s*${bEsc}|${bEsc}\\s*-\\s*${aEsc})\\b`);
  if (directPair.test(cleanEvidence)) return true;

  const jsonPair = new RegExp(
    `(?:team_score|home_score)["']?\\s*[:=]\\s*${aEsc}[^\\n}]{0,60}(?:opponent_score|away_score)["']?\\s*[:=]\\s*${bEsc}|` +
      `(?:team_score|home_score)["']?\\s*[:=]\\s*${bEsc}[^\\n}]{0,60}(?:opponent_score|away_score)["']?\\s*[:=]\\s*${aEsc}`,
    'i'
  );
  return jsonPair.test(cleanEvidence);
}
