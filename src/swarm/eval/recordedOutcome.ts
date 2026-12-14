/**
 * Read the outcome a stored run recorded.
 *
 * `swarm_run_debug` keeps the manager `outputDigest`, which is cut at 600
 * characters. The cut can land inside the scorecard notes, so this parser
 * reads only the closed `picks` array and the two flags that follow it.
 * No Node API is used: the core must stay portable.
 */

export interface RecordedPick {
    market: string;
    team: string;
    row?: string;
}

export interface ParsedRecordedOutcome {
    picks: RecordedPick[];
    wageringPass: boolean;
    criticApproved: boolean;
}

export interface StoredToolResult {
    tool: string;
    success: boolean;
    summary: string;
}

/**
 * Read the structured tool results a v2 run stored: the run-level list first,
 * then each seat's list. One entry per tool; the first entry wins.
 */
export function readStoredToolResults(payload: any): StoredToolResult[] {
    const out: StoredToolResult[] = [];
    const seen = new Set<string>();
    const push = (entry: any): void => {
        if (!entry || typeof entry !== 'object') return;
        const tool = typeof entry.tool === 'string' ? entry.tool.trim() : '';
        if (!tool || seen.has(tool)) return;
        seen.add(tool);
        out.push({
            tool,
            success: entry.success === true,
            summary: String(entry.summary || '').slice(0, 600)
        });
    };
    if (Array.isArray(payload?.toolResults)) payload.toolResults.forEach(push);
    for (const seat of Object.values<any>(payload?.seats || {})) {
        if (Array.isArray(seat?.toolResults)) seat.toolResults.forEach(push);
    }
    return out;
}

function readBooleanField(text: string, key: string, from: number): boolean | undefined {
    const match = new RegExp(`"${key}"\\s*:\\s*(true|false)`).exec(text.slice(from));
    if (!match) return undefined;
    return match[1] === 'true';
}

/** Index of the `]` that closes the array opened at `open`, or -1. */
function closeOfArray(text: string, open: number): number {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = open; i < text.length; i += 1) {
        const ch = text[i]!;
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '[' || ch === '{') depth += 1;
        else if (ch === ']' || ch === '}') {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

export function parseRecordedOutcome(digest: string): ParsedRecordedOutcome | undefined {
    const text = String(digest || '');
    const key = text.indexOf('"picks"');
    if (key < 0) return undefined;
    const open = text.indexOf('[', key);
    if (open < 0) return undefined;
    const close = closeOfArray(text, open);
    if (close < 0) return undefined;

    let parsed: unknown;
    try {
        parsed = JSON.parse(text.slice(open, close + 1));
    } catch {
        return undefined;
    }
    if (!Array.isArray(parsed)) return undefined;

    const picks: RecordedPick[] = [];
    for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') return undefined;
        const pick = entry as Record<string, unknown>;
        if (typeof pick.market !== 'string' || typeof pick.team !== 'string') return undefined;
        picks.push({
            market: pick.market,
            team: pick.team,
            ...(typeof pick.row === 'string' ? { row: pick.row } : {})
        });
    }

    // The flags that belong to the pick set follow the array. The copies
    // inside scorecard notes stay out of the search window.
    const wageringPass = readBooleanField(text, 'wageringPass', close + 1);
    const criticApproved = readBooleanField(text, 'criticApproved', close + 1);
    if (wageringPass === undefined || criticApproved === undefined) return undefined;
    return { picks, wageringPass, criticApproved };
}
