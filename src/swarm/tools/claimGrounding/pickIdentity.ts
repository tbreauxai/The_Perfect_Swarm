/**
 * Pick identity helpers shared by veto matching and feedback target extraction.
 */

import { matchTeamByLabel } from '../injuryAttribution.ts';
import type { RowOptionEntry } from '../marketRowBinding.ts';

export interface PickIdentifierInfo {
  rowId?: string;
  label: string;
  aliases: string[];
  eventId?: string;
}

export function addPickSourceAliases(aliases: Set<string>, src: string): void {
  if (!src) return;
  const entry = matchTeamByLabel(src);
  if (entry) {
    aliases.add(entry.name.toLowerCase());
    if (entry.abbr && entry.abbr.length >= 2) aliases.add(entry.abbr.toLowerCase());
    if (entry.city && entry.city.length >= 3) aliases.add(entry.city.toLowerCase());
    const words = entry.name.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
    const lastWord = words[words.length - 1];
    if (lastWord !== undefined) aliases.add(lastWord);
  }
  const stripped = src
    .replace(/\b(?:R\d+|SPR|ML|TOT|moneyline|spread|over|under|home|away)\b/gi, ' ')
    .replace(/[+-]\d+(?:\.\d+)?/g, ' ')
    .replace(/[\(\)\[\]\:\|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length >= 4) {
    aliases.add(stripped.toLowerCase());
  }
}

export function buildPickIdentifierInfo(
  pk: any,
  rowMap?: Map<string, RowOptionEntry>
): PickIdentifierInfo {
  const rawSide = typeof pk === 'string'
    ? pk.trim()
    : String(pk?.side || pk?.pick || pk?.selection || pk?.team || '').trim();
  const rowField = typeof pk === 'object' && pk
    ? String(pk.row || pk.id || '').trim()
    : '';
  const rowMatch = rowField.match(/\b(R\d+)\b/i) || rawSide.match(/\b(R\d+)\b/i);
  const rowCapture = rowMatch?.[1];
  const rowId = rowCapture ? rowCapture.toUpperCase() : undefined;
  const rowEntry = rowId ? rowMap?.get(rowId) : undefined;
  const label = rawSide || rowEntry?.text || rowId || '';
  const aliases = new Set<string>();
  for (const src of [rawSide, rowEntry?.text].filter((x): x is string => Boolean(x))) {
    addPickSourceAliases(aliases, src);
  }
  return {
    ...(rowId ? { rowId } : {}),
    label,
    aliases: Array.from(aliases),
    ...(typeof pk === 'object' && pk?.event_id ? { eventId: String(pk.event_id) } : (rowEntry?.eventId ? { eventId: rowEntry.eventId } : {}))
  };
}
