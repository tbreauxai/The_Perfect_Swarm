/**
 * Slate model-signal parsing.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { parseGameHeaders } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { rxGroup } from './groundingRules.ts';

export type ParsedModelSignal = 'lean_home' | 'lean_away' | 'neutral' | 'none';

function normalizeParsedModelSignal(raw: unknown): ParsedModelSignal {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'lean_home') return 'lean_home';
  if (s === 'lean_away') return 'lean_away';
  if (s === 'neutral') return 'neutral';
  return 'none';
}

/**
 * Parses each game's actual `model_signal` tag from COMPACT SLATE lines (`lean_home`,
 * `lean_away`, `neutral`, or `none` when omitted).
 */
export function parseCompactSlateModelSignals(
  slateText: string = '',
  headers?: GameHeader[]
): Map<string, ParsedModelSignal> {
  const byEvent = new Map<string, ParsedModelSignal>();
  const resolvedHeaders = headers && headers.length > 0 ? headers : parseGameHeaders(slateText);

  for (const h of resolvedHeaders) {
    if (!h?.eventId) continue;
    byEvent.set(h.eventId, normalizeParsedModelSignal(h.modelSignal));
  }

  if (slateText && typeof slateText === 'string') {
    for (const rawLine of slateText.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const evMatch =
        line.match(/\bevent_id=([a-z0-9_-]+)/i) ||
        line.match(/^([a-z][a-z0-9_-]*-\d+)\s*\|/i);
      if (!evMatch) continue;
      const evId = rxGroup(evMatch, 1).trim();
      const sigMatch = line.match(/\bmodel_signal=([a-z_-]+)/i);
      const parsedSig = sigMatch ? normalizeParsedModelSignal(sigMatch[1]) : 'none';
      if (!byEvent.has(evId) || (byEvent.get(evId) === 'none' && parsedSig !== 'none')) {
        byEvent.set(evId, parsedSig);
      }
    }
  }

  return byEvent;
}

export const MODEL_SIGNAL_NEGATED_REGEX =
  /\b(?:no|without|lacks?|missing|absent|not\s+supported\s+by|against|contrary\s+to|despite|ignoring|no\s+active|disqualif\w*(?:\s+for)?|cannot\s+claim|does\s+not\s+(?:hold|have|provide|offer|grant)|negat\w*|ruled\s+out\s+as)\s+(?:a\s+|any\s+|explicit\s+|clear\s+|directional\s+)?(?:model[_\s-]?signal|lean[_\s-]?(?:home|away))\b|\bmodel[_\s-]?signal\s*(?:=|is|:)?\s*(?:none|neutral|n\/a|absent|missing|omitted|untagged)\b|\b(?:neutral|absent|missing|omitted)\s+model[_\s-]?signal\b/i;

export const MODEL_SIGNAL_EXPLICIT_DIR_REGEX = /\b(lean[_\s-]?home|lean[_\s-]?away)\b/i;

export const MODEL_SIGNAL_SUPPORT_REGEX = /\bmodel[_\s-]?signal\b/i;
