/**
 * Turn one stored production run into an `EvalCase` for the accuracy gate.
 *
 * The run comes from `public.swarm_run_debug` (see
 * `supabase/migrations/20261120_swarm_run_debug.sql`), which is what
 * `persistRunDebugRecord()` writes. The table has exactly three columns:
 * `workflow_id`, `created_at` and `payload`. There is no `app_id` column; the
 * app is `payload.ownerAppId`.
 *
 * Two kinds of case come out of it:
 *   - replay case: needs the seed manifest (`--manifest`) and stored tool
 *     results. The manifest is not stored in the row and is never invented.
 *   - recorded-outcome case: no manifest and no tool results are needed. It
 *     asserts the picks and flags in the manager `outputDigest`.
 * A missing row is a hard error. A row with neither tool evidence nor a
 * readable outcome is a hard error too; nothing is written.
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   npx tsx scripts/record-eval-case.ts --workflow-id wf-... \
 *     [--manifest ./seed-manifest.json] [--app duelodds] \
 *     [--out ./case.json | --append-to tests/eval/fixtures/duelodds.json]
 *
 * Read-only: one GET against Supabase. No Qdrant write. No model call.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { EvalCase } from '../src/swarm/eval/accuracyEval.ts';
import { parseRecordedOutcome, readStoredToolResults } from '../src/swarm/eval/recordedOutcome.ts';
import { DUELODDS_TOOL_NAMES, GENERIC_TOOL_NAMES, getAppProfile } from '../src/swarm/appProfiles.ts';

export const RUN_DEBUG_TABLE = 'swarm_run_debug';
/** The only columns the table has. `app_id` does not exist. */
export const RUN_DEBUG_SELECT = 'workflow_id,created_at,payload';
const TOOL_NAMES: string[] = Array.from(new Set([...GENERIC_TOOL_NAMES, ...DUELODDS_TOOL_NAMES]));

export interface StoredRunRow {
    workflow_id: string;
    created_at: string;
    payload: unknown;
}

export interface StoredRun {
    workflowId: string;
    createdAt: string;
    appId: string;
    toolResults: Record<string, { success: boolean; summary: string }>;
    unmappedHeaders: string[];
    /** Seed manifest the run stored (v2 payloads only). */
    manifest?: any;
    /** Manager output digest: the only outcome record in the row. */
    managerDigest: string;
    agreementLevel: string;
}

export function parseArgs(argv: string[]): Record<string, string> {
    const args: Record<string, string> = {};
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (!token.startsWith('--')) continue;
        const key = token.slice(2);
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
            throw new Error(`missing value for --${key}`);
        }
        args[key] = value;
        i += 1;
    }
    return args;
}

function tokens(text: string): Set<string> {
    return new Set(
        text
            .replace(/&/g, ' and ')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((part) => part && part !== 'and' && part !== 'v1')
    );
}

/** `get_injury_and_roster_delta_v1` -> header `[INJURY & ROSTER DELTA: ...]`. */
export function toolForHeader(header: string): string | undefined {
    const headerTokens = tokens(header);
    return TOOL_NAMES.find((name) => {
        const toolTokens = tokens(name.replace(/^get_/, '').replace(/_v\d+$/, ''));
        return toolTokens.size > 0 && Array.from(toolTokens).every((part) => headerTokens.has(part));
    });
}

/** Split seat evidence into `[HEADER: ...]` blocks and keep the ones that name a tool. */
export function extractToolResults(evidence: string): {
    toolResults: Record<string, { success: boolean; summary: string }>;
    unmappedHeaders: string[];
} {
    const toolResults: Record<string, { success: boolean; summary: string }> = {};
    const unmappedHeaders: string[] = [];
    const blocks = String(evidence || '').split(/(?=^\[[A-Z][A-Z0-9 &/._-]{2,60}?:)/m);
    for (const raw of blocks) {
        const block = raw.trim();
        if (!block) continue;
        const match = block.match(/^\[([A-Z][A-Z0-9 &/._-]{2,60}?):/);
        if (!match) continue;
        const tool = toolForHeader(match[1]!);
        if (!tool || toolResults[tool]) {
            if (!tool) unmappedHeaders.push(match[1]!);
            continue;
        }
        toolResults[tool] = { success: true, summary: block.slice(0, 600) };
    }
    return { toolResults, unmappedHeaders };
}

export function readStoredRun(payload: any, fallbackWorkflowId: string, fallbackCreatedAt = ''): StoredRun {
    if (!payload || typeof payload !== 'object') {
        throw new Error(`${RUN_DEBUG_TABLE}.payload is not a JSON object`);
    }
    const appId = String(payload.ownerAppId || '').trim();
    if (!appId) throw new Error(`stored run has no payload.ownerAppId, so its app is unknown`);
    const toolResults: StoredRun['toolResults'] = {};
    // Structured results from a v2 payload win over parsing the text blobs.
    for (const result of readStoredToolResults(payload)) {
        toolResults[result.tool] = { success: result.success, summary: result.summary };
    }
    const unmappedHeaders: string[] = [];
    for (const seat of Object.values<any>(payload.seats || {})) {
        const found = extractToolResults(String(seat?.toolResultsSent || ''));
        for (const [tool, result] of Object.entries(found.toolResults)) {
            if (!toolResults[tool]) toolResults[tool] = result;
        }
        unmappedHeaders.push(...found.unmappedHeaders);
    }
    return {
        workflowId: String(payload.workflowId || fallbackWorkflowId),
        createdAt: String(payload.createdAt || fallbackCreatedAt || ''),
        appId,
        toolResults,
        unmappedHeaders,
        ...(payload.manifest && typeof payload.manifest === 'object' ? { manifest: payload.manifest } : {}),
        managerDigest: String(payload.seats?.manager?.outputDigest || ''),
        agreementLevel: String(payload.agreementLevel || '')
    };
}

/** Read one `swarm_run_debug` row: three columns, app from `payload.ownerAppId`. */
export function readStoredRow(row: any): StoredRun {
    if (!row || typeof row !== 'object') throw new Error(`${RUN_DEBUG_TABLE} row is not an object`);
    const workflowId = typeof row.workflow_id === 'string' ? row.workflow_id.trim() : '';
    if (!workflowId) throw new Error(`${RUN_DEBUG_TABLE} row has no workflow_id`);
    if (!row.payload) throw new Error(`${RUN_DEBUG_TABLE} row ${workflowId} has no payload`);
    return readStoredRun(row.payload, workflowId, String(row.created_at || ''));
}

export function buildRunQuery(url: string, workflowId: string): string {
    return (
        `${url.replace(/\/+$/, '')}/rest/v1/${RUN_DEBUG_TABLE}` +
        `?workflow_id=eq.${encodeURIComponent(workflowId)}` +
        `&select=${RUN_DEBUG_SELECT}&limit=1`
    );
}

export function buildEvalCase(run: StoredRun, manifest: any): EvalCase {
    const tools = Object.keys(run.toolResults);
    return {
        id: `${run.appId}-${run.workflowId}`,
        appId: run.appId,
        recordedFrom:
            `Supabase ${RUN_DEBUG_TABLE} ${run.workflowId} recorded ${run.createdAt} (app ${run.appId}) ` +
            `with ${tools.length} stored tool result(s).`,
        manifest,
        ...(tools.length > 0 ? { toolResults: run.toolResults } : {}),
        expect: {
            ...(tools.length > 0 ? { requiredToolCalls: tools } : {}),
            minSections: tools.length
        }
    };
}

/**
 * Case for a run that stored no manifest and no tool results. It freezes the
 * recorded outcome; the harness parses the same text again and compares.
 */
export function buildRecordedOutcomeCase(run: StoredRun): EvalCase | undefined {
    const outcome = parseRecordedOutcome(run.managerDigest);
    if (!outcome || !run.agreementLevel) return undefined;
    return {
        id: `${run.appId}-recorded-${run.workflowId}`,
        appId: run.appId,
        recordedFrom:
            `Supabase ${RUN_DEBUG_TABLE} ${run.workflowId} recorded ${run.createdAt} (app ${run.appId}). ` +
            'The run stored no seed manifest and no tool results; this case asserts the recorded manager outcome only.',
        recordedOutcome: {
            seat: 'manager',
            field: 'outputDigest',
            text: run.managerDigest,
            agreementLevel: run.agreementLevel
        },
        expect: {
            recordedOutcome: {
                pickCount: outcome.picks.length,
                picks: outcome.picks,
                wageringPass: outcome.wageringPass,
                criticApproved: outcome.criticApproved,
                agreementLevel: run.agreementLevel
            }
        }
    };
}

function readManifest(path: string): any {
    let parsed: any;
    try {
        parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err: any) {
        throw new Error(`cannot read --manifest ${path}: ${err?.message || err}`);
    }
    for (const key of ['candidate_id', 'game_id', 'sport', 'market_type']) {
        if (!parsed || typeof parsed[key] !== 'string' || !parsed[key].trim()) {
            throw new Error(`--manifest ${path} lacks ${key}; it must be the seed manifest the run used`);
        }
    }
    return parsed;
}

function appendCase(fixturePath: string, testCase: EvalCase): void {
    let existing: any;
    try {
        existing = JSON.parse(readFileSync(fixturePath, 'utf8'));
    } catch (err: any) {
        throw new Error(`cannot read --append-to ${fixturePath}: ${err?.message || err}`);
    }
    const list: any[] = Array.isArray(existing) ? existing : existing?.cases;
    if (!Array.isArray(list)) throw new Error(`${fixturePath} has no cases array`);
    if (list.some((entry) => entry?.id === testCase.id)) {
        throw new Error(`case ${testCase.id} is already in ${fixturePath}`);
    }
    list.push(testCase);
    const next = Array.isArray(existing) ? list : { ...existing, cases: list };
    writeFileSync(fixturePath, `${JSON.stringify(next, null, 2)}\n`);
}

function supabaseConfig(): { url: string; key: string } {
    const url = String(process.env.SUPABASE_URL || '').trim();
    const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || '').trim();
    if (!url || !key) {
        throw new Error(
            'no Supabase credentials: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. ' +
                'Without them this script cannot read a real run and will not invent one.'
        );
    }
    return { url: url.replace(/\/+$/, ''), key };
}

async function fetchStoredRun(workflowId: string, appId?: string): Promise<StoredRun> {
    const cfg = supabaseConfig();
    const res = await fetch(buildRunQuery(cfg.url, workflowId), {
        headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` }
    });
    if (!res.ok) {
        throw new Error(`GET ${RUN_DEBUG_TABLE} failed with HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`);
    }
    const rows = (await res.json()) as any[];
    if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error(
            `no stored run ${workflowId} in ${RUN_DEBUG_TABLE}. Rows expire after 7 days; ` +
                'pass a workflow id from that window or nothing is written.'
        );
    }
    const run = readStoredRow(rows[0] as StoredRunRow);
    if (appId && run.appId !== appId) {
        throw new Error(`stored run ${workflowId} belongs to app ${run.appId}, not ${appId}`);
    }
    return run;
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    const workflowId = String(args['workflow-id'] || '').trim();
    const manifestPath = String(args.manifest || '').trim();
    if (!workflowId) {
        throw new Error(
            'usage: npx tsx scripts/record-eval-case.ts --workflow-id <id> [--manifest <seed-manifest.json>] ' +
                '[--app <appId>] [--out <file> | --append-to <fixture.json>]'
        );
    }

    const run = await fetchStoredRun(workflowId, args.app ? String(args.app).trim() : undefined);
    if (!getAppProfile(run.appId)) throw new Error(`no app profile for ${run.appId}`);

    const toolCount = Object.keys(run.toolResults).length;
    const manifest = manifestPath ? readManifest(manifestPath) : run.manifest;
    let testCase: EvalCase;
    if (manifest && toolCount > 0) {
        testCase = buildEvalCase(run, manifest);
        console.error(
            `[record-eval-case] built a full replay case with ${toolCount} stored tool result(s) and ` +
                (manifestPath ? 'the --manifest file.' : 'the manifest stored in the payload.')
        );
    } else {
        const outcomeCase = buildRecordedOutcomeCase(run);
        if (!outcomeCase) {
            throw new Error(
                `stored run ${workflowId} has no parsable manager outcome, ` +
                    `${toolCount} tool result(s) and ${manifest ? 'a' : 'no'} manifest, ` +
                    'so it cannot become an eval case. Nothing is written.'
            );
        }
        testCase = outcomeCase;
        console.error(
            '[record-eval-case] the run has ' +
                (manifest ? 'a manifest but no tool results' : 'no manifest and no tool results') +
                '; the case asserts the recorded outcome only.'
        );
    }

    if (run.unmappedHeaders.length > 0) {
        console.error(
            `[record-eval-case] dropped ${run.unmappedHeaders.length} evidence header(s) that name no app tool: ` +
                Array.from(new Set(run.unmappedHeaders)).join(', ')
        );
    }
    if (toolCount === 0) {
        console.error('[record-eval-case] the stored run holds no tool evidence; the case has no tool results.');
    }
    if (!manifestPath && !run.manifest) {
        console.error(
            '[record-eval-case] lessons are not stored in ' + RUN_DEBUG_TABLE + '; the case carries none.'
        );
    }

    if (args['append-to']) {
        appendCase(String(args['append-to']), testCase);
        console.error(`[record-eval-case] appended ${testCase.id} to ${args['append-to']}`);
        return;
    }
    const json = `${JSON.stringify(testCase, null, 2)}\n`;
    if (args.out) {
        writeFileSync(String(args.out), json);
        console.error(`[record-eval-case] wrote ${args.out}`);
    } else {
        process.stdout.write(json);
    }
}

if (process.argv[1] && process.argv[1].includes('record-eval-case')) {
    main().catch((err: any) => {
        console.error(`[record-eval-case] ${err?.message || err}`);
        process.exitCode = 1;
    });
}
