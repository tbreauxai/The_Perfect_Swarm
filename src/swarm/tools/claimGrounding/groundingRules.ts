/**
 * Shared grounding rule strings and the core grounding types.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

export const GROUNDING_RULE = `GROUNDING:
- Do not cite a score, goals-allowed, or health claim unless it is in a successful tool result.
- If key players on that team are OUT, do not call the team relatively healthy.
- A vetoed leg is removed from picks. Do not rewrite it as a recommended single bet.`;

export const FORM_GROUNDING_BULLETS = `- Do not cite a record, L2, or score unless it is in a successful tool result for that team.
- If you did not call the form tool, do not invent the record.
- If a tool returned data, do not say fundamentals or market data are missing.
- A pass is fine. Do not pad it with ungrounded form.`;

export const FORM_GROUNDING_RULE = `GROUNDING:
${FORM_GROUNDING_BULLETS}`;

export const VETO_STICKS_RULE = `VETO STICKS:
- A Critic veto for ungrounded form, missing market, or fatal injury removes that leg.
- Do not repeat the vetoed claim in a later attempt or in the final analysis.
- Do not put a vetoed leg back into picks.
- If every leg is vetoed, the result is a pass.`;


export interface GroundingAuditResult {
  pass: boolean;
  violations: string[];
  flags: string[];
  feedback?: string;
  vetoedLegs?: VetoedLegTarget[];
  vetoedClaims?: string[];
}

export interface VetoedLegTarget {
  rowId?: string;
  eventId?: string;
  teamLabel?: string;
  teamAliases: string[];
  reason: string;
}

export interface TeamDescriptor {
  key: string;
  label: string;
  abbr?: string;
  sport?: string;
  nameAliases: string[];
  abbrAliases: string[];
  allAliases: string[];
  eventIds: string[];
}

/**
 * Reads a regex capture group, treating a missing group as an empty string.
 * Callers guard the match itself (`if (m)`), so the group is present at runtime.
 */
export function rxGroup(match: ArrayLike<string> | null | undefined, index: number): string {
  return match?.[index] ?? '';
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeText(value: string): string {
  return value.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-');
}
