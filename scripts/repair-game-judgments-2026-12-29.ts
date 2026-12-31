/**
 * One-off historical data repair tool for game_judgments rows on 2026-12-29.
 *
 * REPAIR STATUS: APPLIED on 2026-12-30 through the connected Supabase SQL tool
 * on project uthqgfryvdyccvhosfpu. The SQL guard was:
 *   game_date = '2026-12-29'
 *   AND judgment_error IS NULL
 *   AND validation_flag IS NULL
 *   AND judgment_attempts = 0
 *   AND status = 'judge_failed'
 *   AND model_snapshot->'per_game_beta'->>'reason' LIKE 'analyst_invalid:%'
 * The SQL wrote only:
 *   judgment_error = left(model_snapshot->'per_game_beta'->>'reason', 1000)
 *   validation_flag = 'validation_failed'
 * It returned exactly 7 rows. Nothing else was written. The 7 rows never recorded
 * a real attempt count, so judgment_attempts stays 0 and remains unresolved; do not
 * invent a count.
 *
 * This script is documented history, not a live fix. It is idempotent and dry-run
 * by default. Do NOT run it with --apply against an already-repaired table.
 *
 * Scope: rows left by a failed per-game-beta validation with blank validation_flag,
 * blank judgment_error, and judgment_attempts = 0. The script fills only provably
 * missing fields:
 *   - judgment_error from the stored model_snapshot.per_game_beta.reason (<= 1000 chars)
 *   - validation_flag = 'validation_failed' when that stored reason is a validation rejection
 *   - judgment_attempts only when the row itself records a real positive attempt count
 *
 * It never changes side, pick fields, status, model_snapshot, or any other column.
 * It never touches a date other than 2026-12-29.
 *
 * Usage:
 *   npx tsx scripts/repair-game-judgments-2026-12-29.ts
 *   npx tsx scripts/repair-game-judgments-2026-12-29.ts --apply
 *   npx tsx scripts/repair-game-judgments-2026-12-29.ts --input-json /path/to/rows.json
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseDotenv } from 'dotenv';

const TARGET_DATE = '2026-12-29';
const TARGET_PROJECT_REF = 'uthqgfryvdyccvhosfpu';
const TARGET_HOST = `${TARGET_PROJECT_REF}.supabase.co`;
const ALLOWED_PATCH_KEYS = new Set(['judgment_error', 'validation_flag', 'judgment_attempts']);
const SELECT_COLUMNS = [
  'id',
  'game_date',
  'event_id',
  'sport',
  'home_team',
  'away_team',
  'side',
  'status',
  'schema_version',
  'validation_flag',
  'judgment_error',
  'judgment_attempts',
  'rejudge_count',
  'judged_at',
  'workflow_id',
  'judge_source',
  'model_snapshot'
].join(',');

type JsonObject = Record<string, unknown>;

type JudgmentRow = {
  id: string;
  game_date: string;
  event_id: string;
  sport: string;
  home_team: string;
  away_team: string;
  side?: string | null;
  status?: string | null;
  schema_version?: number | string | null;
  validation_flag?: string | null;
  judgment_error?: string | null;
  judgment_attempts?: number | string | null;
  rejudge_count?: number | string | null;
  judged_at?: string | null;
  workflow_id?: string | null;
  judge_source?: string | null;
  model_snapshot?: JsonObject | null;
};

type RepairPlan = {
  row: JudgmentRow;
  status: 'ready' | 'unresolved' | 'noop';
  patch: JsonObject;
  before: JsonObject;
  after: JsonObject;
  changedFields: string[];
  notes: string[];
  reason: string | null;
  marketFromReason: string;
};

type CliOptions = {
  apply: boolean;
  inputJson: string | null;
};

function asRecord(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || String(value).trim() === '';
}

function betaOf(row: JudgmentRow): JsonObject | null {
  const snapshot = asRecord(row.model_snapshot);
  return asRecord(snapshot?.per_game_beta);
}

function betaReason(row: JudgmentRow): string | null {
  const reason = betaOf(row)?.reason;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}

function positiveAttemptCount(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function recordedAttemptCount(row: JudgmentRow): number | null {
  const snapshot = asRecord(row.model_snapshot);
  const beta = betaOf(row);
  const candidates = [
    beta?.attempts,
    beta?.judgment_attempts,
    snapshot?.attempts,
    snapshot?.judgment_attempts
  ];
  for (const candidate of candidates) {
    const count = positiveAttemptCount(candidate);
    if (count !== null) return count;
  }
  return null;
}

function deriveMarketFromReason(reason: string | null): string {
  if (!reason) return 'unknown';
  if (reason.includes('margin_vs_market')) return 'margin/spread';
  if (reason.includes('total_vs_market')) return 'total';
  return 'unknown';
}

function rowView(row: JudgmentRow, override: JsonObject = {}): JsonObject {
  const next: JsonObject = { ...row, ...override };
  return {
    id: next.id ?? null,
    game_date: next.game_date ?? null,
    event_id: next.event_id ?? null,
    sport: next.sport ?? null,
    home_team: next.home_team ?? null,
    away_team: next.away_team ?? null,
    side: next.side ?? null,
    status: next.status ?? null,
    validation_flag: next.validation_flag ?? null,
    judgment_error: next.judgment_error ?? null,
    judgment_attempts: next.judgment_attempts ?? null,
    rejudge_count: next.rejudge_count ?? null,
    judged_at: next.judged_at ?? null,
    workflow_id: next.workflow_id ?? null,
    judge_source: next.judge_source ?? null,
    per_game_beta_reason: betaReason(row)
  };
}

function isCandidate(row: JudgmentRow): boolean {
  return isBlank(row.judgment_error) && isBlank(row.validation_flag) && Number(row.judgment_attempts ?? 0) === 0;
}

function planRow(row: JudgmentRow): RepairPlan {
  const reason = betaReason(row);
  const beta = betaOf(row);
  const notes: string[] = [];
  const errors: string[] = [];

  if (!reason) {
    errors.push('model_snapshot.per_game_beta.reason is missing; cannot quote a real reason');
  }

  const hasValidationEvidence = Boolean(
    (reason && /^analyst_invalid:/i.test(reason)) ||
      beta?.validation_flag === 'validation_failed' ||
      beta?.status === 'validation_failed'
  );
  if (reason && !hasValidationEvidence) {
    errors.push('stored reason does not establish a validation rejection');
  }

  const patch: JsonObject = {};
  if (errors.length === 0 && reason) {
    if (isBlank(row.judgment_error)) {
      const quoted = reason.slice(0, 1000);
      patch.judgment_error = quoted;
      if (reason.length > quoted.length) {
        notes.push(`reason truncated from ${reason.length} to 1000 chars, matching the writer limit`);
      }
    }
    if (isBlank(row.validation_flag)) {
      patch.validation_flag = 'validation_failed';
    }

    const recordedAttempts = recordedAttemptCount(row);
    if (Number(row.judgment_attempts ?? 0) === 0) {
      if (recordedAttempts !== null) {
        patch.judgment_attempts = recordedAttempts;
        notes.push(`judgment_attempts filled from recorded count ${recordedAttempts}`);
      } else {
        notes.push('no positive attempt count recorded in row; judgment_attempts left unchanged at 0');
      }
    }
  }

  for (const key of Object.keys(patch)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) {
      throw new Error(`Refusing unexpected patch key '${key}' for ${row.event_id}`);
    }
  }

  const changedFields = Object.keys(patch);
  const status: RepairPlan['status'] =
    errors.length > 0 ? 'unresolved' : changedFields.length === 0 ? 'noop' : 'ready';

  return {
    row,
    status,
    patch,
    before: rowView(row),
    after: rowView(row, patch),
    changedFields,
    notes: errors.length > 0 ? errors : notes,
    reason,
    marketFromReason: deriveMarketFromReason(reason)
  };
}

function loadEnv(): Record<string, string | undefined> {
  const fromFiles: Record<string, string> = {};
  for (const name of ['.env', '.env.local']) {
    const path = resolve(process.cwd(), name);
    if (!existsSync(path)) continue;
    try {
      Object.assign(fromFiles, parseDotenv(readFileSync(path, 'utf8')));
    } catch {
      // Ignore unreadable local env files; missing config is reported below.
    }
  }
  const procEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') procEnv[key] = value;
  }
  return { ...fromFiles, ...procEnv };
}

function getLiveConfig(): { url: string; key: string } {
  const env = loadEnv();
  const url = String(env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || '').trim();
  if (!url || !key) {
    throw new Error(
      'Missing Supabase live config: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SERVICE_KEY).'
    );
  }

  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    throw new Error(`Invalid SUPABASE_URL: cannot parse host`);
  }
  if (host !== TARGET_HOST) {
    throw new Error(`Refusing project host '${host}': expected '${TARGET_HOST}' (${TARGET_PROJECT_REF}).`);
  }
  return { url, key };
}

function authHeaders(key: string, prefer?: string): Record<string, string> {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(prefer ? { Prefer: prefer } : {})
  };
}

async function fetchRows(cfg: { url: string; key: string }): Promise<JudgmentRow[]> {
  const url = `${cfg.url}/rest/v1/game_judgments?game_date=eq.${encodeURIComponent(TARGET_DATE)}&select=${SELECT_COLUMNS}&order=event_id.asc`;
  const res = await fetch(url, { method: 'GET', headers: authHeaders(cfg.key) });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Supabase read failed [${res.status}]: ${text.slice(0, 300)}`);
  }
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : [];
  } catch {
    throw new Error('Supabase read returned invalid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Supabase read did not return an array');
  }
  return parsed as JudgmentRow[];
}

async function applyPatch(cfg: { url: string; key: string }, plan: RepairPlan): Promise<void> {
  if (plan.status !== 'ready') return;
  const patchKeys = Object.keys(plan.patch);
  if (patchKeys.length === 0) return;
  for (const key of patchKeys) {
    if (!ALLOWED_PATCH_KEYS.has(key)) {
      throw new Error(`Refusing unexpected patch key '${key}' for ${plan.row.event_id}`);
    }
  }

  const url = `${cfg.url}/rest/v1/game_judgments?game_date=eq.${encodeURIComponent(TARGET_DATE)}&id=eq.${encodeURIComponent(plan.row.id)}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: authHeaders(cfg.key, 'return=representation'),
    body: JSON.stringify(plan.patch)
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`PATCH failed [${res.status}] for ${plan.row.event_id}: ${text.slice(0, 300)}`);
  }
  let updated: any;
  try {
    updated = text ? JSON.parse(text) : null;
  } catch {
    updated = null;
  }
  if (!Array.isArray(updated) || updated.length !== 1) {
    throw new Error(`PATCH did not return exactly one updated row for ${plan.row.event_id}`);
  }
  for (const [key, expected] of Object.entries(plan.patch)) {
    if (JSON.stringify(updated[0]?.[key]) !== JSON.stringify(expected)) {
      throw new Error(`PATCH verification failed for ${plan.row.event_id}.${key}`);
    }
  }
}

function parseArgs(argv: string[]): CliOptions {
  let apply = false;
  let inputJson: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--input-json') {
      const next = argv[i + 1];
      if (!next) throw new Error('--input-json needs a file path');
      inputJson = next;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npx tsx scripts/repair-game-judgments-2026-12-29.ts [--apply] [--input-json <file>]');
      console.log('Dry run is the default. --input-json is for offline dry-run checks only.');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (apply && inputJson) {
    throw new Error('--apply cannot be used with --input-json');
  }
  return { apply, inputJson };
}

function printPlan(index: number, total: number, plan: RepairPlan): void {
  console.log(`\n[${index}/${total}] ${plan.row.event_id}`);
  console.log(`  id: ${plan.row.id}`);
  console.log(`  teams: ${plan.row.away_team} @ ${plan.row.home_team}`);
  console.log(
    `  side: ${JSON.stringify(plan.row.side ?? null)}  status: ${JSON.stringify(plan.row.status ?? null)}  market (no DB column; from reason): ${plan.marketFromReason}`
  );
  console.log(`  before: ${JSON.stringify(plan.before)}`);
  console.log(`  patch:  ${JSON.stringify(plan.patch)}`);
  console.log(`  after:  ${JSON.stringify(plan.after)}`);
  console.log(`  changed_fields: ${plan.changedFields.length ? plan.changedFields.join(', ') : '(none)'}`);
  for (const note of plan.notes) console.log(`  note: ${note}`);
  console.log(`  decision: ${plan.status.toUpperCase()}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  let cfg: { url: string; key: string } | null = null;
  let rows: JudgmentRow[];
  let source: string;

  if (options.inputJson) {
    const path = resolve(process.cwd(), options.inputJson);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!Array.isArray(raw)) throw new Error('input JSON must be an array of game_judgments rows');
    rows = raw as JudgmentRow[];
    for (const row of rows) {
      if (String(row?.game_date ?? '') !== TARGET_DATE) {
        throw new Error(`Refusing input row for date '${String(row?.game_date ?? '')}': only ${TARGET_DATE} is allowed`);
      }
    }
    source = `offline JSON snapshot ${options.inputJson} (dry run only)`;
    console.log(`Target project ref required for live apply: ${TARGET_PROJECT_REF}`);
  } else {
    cfg = getLiveConfig();
    console.log(`Project ref verified: ${TARGET_PROJECT_REF} (${cfg.url})`);
    rows = await fetchRows(cfg);
    source = 'live Supabase game_judgments';
  }

  const candidates = rows.filter(isCandidate).sort((a, b) => String(a.event_id).localeCompare(String(b.event_id)));
  console.log(`Mode: ${options.apply ? 'APPLY' : 'DRY RUN (no writes)'}`);
  console.log(`Source: ${source}`);
  console.log(`Date: ${TARGET_DATE} (only date touched)`);
  console.log(`Rows scanned: ${rows.length}`);
  console.log(`Candidate rows (blank validation_flag + blank judgment_error + judgment_attempts=0): ${candidates.length}`);

  if (candidates.length === 0) {
    console.log('Nothing to repair. Idempotent no-op.');
    return;
  }

  const plans = candidates.map(planRow);
  for (let i = 0; i < plans.length; i++) {
    printPlan(i + 1, plans.length, plans[i]!);
  }

  const nonNullFieldPatches = plans.filter((plan) => Object.prototype.hasOwnProperty.call(plan.patch, 'judgment_attempts'));
  if (nonNullFieldPatches.length > 0) {
    console.log(
      `\nFIELDS BEYOND NULL FIELDS: ${nonNullFieldPatches.length} row(s) would also fill judgment_attempts from a recorded positive count.`
    );
  } else {
    console.log('\nFIELDS BEYOND NULL FIELDS: none. Proposed patches only fill blank judgment_error and validation_flag.');
  }

  const unresolved = plans.filter((plan) => plan.status === 'unresolved');
  if (unresolved.length > 0) {
    console.log(`UNRESOLVED (left alone): ${unresolved.map((plan) => plan.row.event_id).join(', ')}`);
  }

  if (!options.apply) {
    console.log('\nDRY RUN COMPLETE. No writes performed.');
    return;
  }

  if (!cfg) throw new Error('Live config missing for apply');
  for (const plan of plans) {
    if (plan.status !== 'ready') continue;
    await applyPatch(cfg, plan);
    console.log(`APPLIED ${plan.row.event_id}: ${plan.changedFields.join(', ')}`);
  }
  console.log('\nAPPLY COMPLETE.');
}

main().catch((err: unknown) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
