/**
 * Turn one stored production run into an `EvalCase` for the accuracy gate.
 *
 * The run comes from `public.swarm_run_debug` (see
 * `supabase/migrations/20261120_swarm_run_debug.sql`), which is what
 * `persistRunDebugRecord()` writes: one row per workflow id with
 * `workflow_id`, `created_at` and a `payload` jsonb holding the run debug
 * record (owner app, per-seat tool evidence, verdicts, edits).
 *
 * The counts are real, so the case says so in `recordedFrom`. Two inputs are
 * not stored in that row and are never invented here:
 *   - the seed manifest, passed with `--manifest` (the manifest the run used);
 *   - the lesson list the ranker saw, which this script leaves out.
 * A missing row, a missing key or a missing manifest is a hard error.
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   npx tsx scripts/record-eval-case.ts \
 *     --workflow-id wf-... --manifest ./manifest.json [--app duelodds] [--out ./case.json]
 *
 * Read-only: one GET against Supabase. No Qdrant write. No model call.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { EvalCase } from '../src/swarm/eval/accuracyEval.ts';
import { DUELODDS_TOOL_NAMES, GENERIC_TOOL_NAMES, getAppProfile } from '../src/swarm/appProfiles.ts';

export const RUN_DEBUG_TABLE = 'swarm_run_debug';
const TOOL_NAMES: string[] = Array.from(new Set([...GENERIC_TOOL_NAMES, ...DUELODDS_TOOL_NAMES]));

export interface StoredRun {
    workflowId: string;
    createdAt: string;
    appId: string;
    toolResults: Record<string, { success: boolean; summary: string }>;
    unmappedHeaders: string[];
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

export function readStoredRun(payload: any, fallbackWorkflowId: string): StoredRun {
    if (!payload || typeof payload !== 'object') {
        throw new Error(`${RUN_DEBUG_TABLE}.payload is not a JSON object`);
    }
    const appId = String(payload.ownerAppId || '').trim();
    if (!appId) throw new Error(`stored run has no payload.ownerAppId, so its app is unknown`);
    const toolResults: StoredRun['toolResults'] = {};
    const unmappedHeaders: string[] = [];
    for (const seat of Object.values<any>(payload.seats || {})) {
        const found = extractToolResults(String(seat?.toolResultsSent || ''));
        Object.assign(toolResults, found.toolResults);
        unmappedHeaders.push(...found.unmappedHeaders);
    }
    return {
        workflowId: String(payload.workflowId || fallbackWorkflowId),
        createdAt: String(payload.createdAt || ''),
        appId,
        toolResults,
        unmappedHeaders
    };
}

export function buildEvalCase(run: StoredRun, manifest: any): EvalCase {
    const tools = Object.keys(run.toolResults);
    return {
        id: `${run.appId}-${run.workflowId}`,
        appId: run.appId,
        recordedFrom: `Supabase ${RUN_DEBUG_TABLE} ${run.workflowId} recorded ${run.createdAt} (app ${run.appId}).`,
        manifest,
        ...(tools.length > 0 ? { toolResults: run.toolResults } : {}),
        expect: {
            ...(tools.length > 0 ? { requiredToolCalls: tools } : {}),
            minSections: tools.length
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
    const query =
        `${cfg.url}/rest/v1/${RUN_DEBUG_TABLE}` +
        `?workflow_id=eq.${encodeURIComponent(workflowId)}` +
        `&select=workflow_id,created_at,payload&limit=1`;
    const res = await fetch(query, {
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
    const run = readStoredRun(rows[0]?.payload, workflowId);
    if (appId && run.appId !== appId) {
        throw new Error(`stored run ${workflowId} belongs to app ${run.appId}, not ${appId}`);
    }
    return run;
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    const workflowId = String(args['workflow-id'] || '').trim();
    const manifestPath = String(args.manifest || '').trim();
    if (!workflowId || !manifestPath) {
        throw new Error(
            'usage: npx tsx scripts/record-eval-case.ts --workflow-id <id> --manifest <seed-manifest.json> [--app <appId>] [--out <file>]'
        );
    }
    const manifest = readManifest(manifestPath);
    const run = await fetchStoredRun(workflowId, args.app ? String(args.app).trim() : undefined);
    const testCase = buildEvalCase(run, manifest);

    if (!getAppProfile(run.appId)) throw new Error(`no app profile for ${run.appId}`);
    if (run.unmappedHeaders.length > 0) {
        console.error(
            `[record-eval-case] dropped ${run.unmappedHeaders.length} evidence header(s) that name no app tool: ` +
                Array.from(new Set(run.unmappedHeaders)).join(', ')
        );
    }
    if (!testCase.toolResults) {
        console.error('[record-eval-case] the stored run holds no tool evidence; case has no tool results.');
    }
    console.error(
        '[record-eval-case] lessons are not stored in ' +
            RUN_DEBUG_TABLE +
            '; the case replays without them. Add them only from the ranker you can inspect.'
    );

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
