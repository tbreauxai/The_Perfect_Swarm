import { normalizeUniversalPayload } from '../engine/universalNormalizer.ts';

/**
 * Maps manager pick row labels (ROW_n) back to the real snapshot eventId.
 *
 * The universal normalizer labels snapshot rows ROW_1..ROW_N. If the manager
 * cites a ROW_n label instead of an eventId, resolve it one-to-one from the same
 * snapshot row. Unresolvable rows and mismatched teams are dropped (never
 * loosened): the pick is removed with a named reason.
 */

export interface SnapshotRowBinding {
    eventId: string;
    teams: string[];
}

export interface DroppedRowLabelPick {
    row: string;
    reason: 'row_not_in_snapshot' | 'eventId_mismatch' | 'team_mismatch' | 'missing_event_id';
    pick: unknown;
}

const ROW_LABEL_RE = /^\[?ROW_(\d+)\]?$/i;
const EVENT_KEY_SEGMENTS = new Set(['eventid', 'event_id', 'gameid', 'game_id']);
const TEAM_KEY_SEGMENTS = new Set([
    'team', 'teamname', 'team_name', 'school', 'schoolname', 'school_name',
    'side', 'pick', 'selection', 'home', 'away', 'hometeam', 'awayteam',
    'home_team', 'away_team', 'matchup', 'match', 'title', 'name', 'label',
    'participant', 'participants', 'opponent',
]);

function keySegment(key: string): string {
    return String(key || '').split('.').pop()!.trim().toLowerCase();
}

function extractRowEventId(row: Record<string, unknown>): string | null {
    for (const [key, value] of Object.entries(row)) {
        if (key === '_rowId' || key === '_rawIndex') continue;
        if (!EVENT_KEY_SEGMENTS.has(keySegment(key))) continue;
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return null;
}

function extractRowTeams(row: Record<string, unknown>): string[] {
    const teams: string[] = [];
    for (const [key, value] of Object.entries(row)) {
        if (key === '_rowId' || key === '_rawIndex') continue;
        if (!TEAM_KEY_SEGMENTS.has(keySegment(key))) continue;
        if (typeof value === 'string' && value.trim()) {
            teams.push(value.trim());
        } else if (Array.isArray(value)) {
            for (const entry of value) {
                if (typeof entry === 'string' && entry.trim()) teams.push(entry.trim());
            }
        }
    }
    return teams;
}

/** Builds ROW_n -> { eventId, teams } from the same snapshot payload given to the manager. */
export function buildRowLabelSnapshotMap(snapshot: unknown): Map<string, SnapshotRowBinding> {
    const map = new Map<string, SnapshotRowBinding>();
    if (snapshot === null || snapshot === undefined) return map;
    const frame = normalizeUniversalPayload(snapshot as any, { skipCompactSlate: true });
    for (const row of frame.rows) {
        const label = String((row as any)._rowId || '').trim().toUpperCase();
        if (!ROW_LABEL_RE.test(label)) continue;
        const eventId = extractRowEventId(row as Record<string, unknown>);
        if (!eventId) continue;
        map.set(label, { eventId, teams: extractRowTeams(row as Record<string, unknown>) });
    }
    return map;
}

function normalizeText(value: string): string {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function sideMatchesRowTeams(side: unknown, teams: string[]): boolean {
    const normSide = normalizeText(typeof side === 'string' ? side : String(side ?? ''));
    if (teams.length === 0) return Boolean(normSide);
    if (!normSide) return false;
    const sideTokens = new Set(normSide.split(' ').filter(token => token.length >= 3));
    return teams.some((team) => {
        const normTeam = normalizeText(team);
        if (!normTeam) return false;
        if (normSide === normTeam) return true;
        if (normTeam.length >= 3 && (normSide.includes(normTeam) || normTeam.includes(normSide))) return true;
        const teamTokens = normTeam.split(' ').filter(token => token.length >= 3);
        return teamTokens.some(token => sideTokens.has(token));
    });
}

function pickSideText(pick: Record<string, any>): string {
    for (const key of ['side', 'pick', 'selection', 'team', 'label', 'name']) {
        const value = pick?.[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
}

function pickRowLabel(pick: Record<string, any>): string | null {
    for (const key of ['row', 'rowId', 'row_id', 'id']) {
        const value = pick?.[key];
        if (typeof value !== 'string') continue;
        const match = value.trim().match(ROW_LABEL_RE);
        if (match) return `ROW_${match[1]}`;
    }
    return null;
}

/**
 * Resolves ROW_n manager picks from snapshot rows. Non-ROW_n picks pass through
 * unchanged. ROW_n picks without a matching snapshot row, eventId, or team are
 * dropped with a named reason.
 */
export function resolveManagerRowLabelPicks(
    picks: unknown[],
    snapshot: unknown,
): { picks: any[]; resolved: number; dropped: DroppedRowLabelPick[] } {
    const out: any[] = [];
    const dropped: DroppedRowLabelPick[] = [];
    let resolved = 0;
    if (!Array.isArray(picks)) return { picks: out, resolved, dropped };

    const bindings = buildRowLabelSnapshotMap(snapshot);
    for (const pick of picks) {
        if (!pick || typeof pick !== 'object' || Array.isArray(pick)) {
            out.push(pick);
            continue;
        }
        const rowLabel = pickRowLabel(pick as Record<string, any>);
        if (!rowLabel) {
            out.push(pick);
            continue;
        }
        const binding = bindings.get(rowLabel);
        if (!binding) {
            dropped.push({ row: rowLabel, reason: 'row_not_in_snapshot', pick });
            continue;
        }
        if (!binding.eventId) {
            dropped.push({ row: rowLabel, reason: 'missing_event_id', pick });
            continue;
        }
        const record = pick as Record<string, any>;
        const existingEventId = String(record.eventId ?? record.event_id ?? '').trim();
        if (existingEventId && existingEventId !== binding.eventId) {
            dropped.push({ row: rowLabel, reason: 'eventId_mismatch', pick });
            continue;
        }
        if (!sideMatchesRowTeams(pickSideText(record), binding.teams)) {
            dropped.push({ row: rowLabel, reason: 'team_mismatch', pick });
            continue;
        }
        record.eventId = binding.eventId;
        record.event_id = binding.eventId;
        resolved += 1;
        out.push(record);
    }
    return { picks: out, resolved, dropped };
}
