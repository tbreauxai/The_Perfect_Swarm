import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildFixtureData,
  buildRunBody,
  FIXTURE_EXPECTATIONS,
  fixtureStats,
  utf8Bytes,
  type FixtureKind,
} from './fixtures.ts';
import {
  CHECKS,
  CHECK_IDS,
  checksForPaths,
  evaluateCheck,
  getCheck,
  parseCheckIds,
  type CheckId,
  type CheckInput,
  type CheckResult,
} from './checks.ts';
import { extractSummary, parseSse, type LiveRunSummary } from './sse.ts';
import {
  formatProviderPrecheckLine,
  loadEnvFiles,
  runProviderPrecheck,
  type ProviderPrecheckSummary,
} from './providers.ts';
import {
  probeLearningMorning,
  type LearningMorningProbeSummary,
} from './serviceProbes.ts';

export const DEFAULT_BASE_URL = 'https://duelodds.pages.dev/api/proxy/swarm';

export interface CliOptions {
  mode: 'quick' | 'full';
  checks?: CheckId[];
  base: string;
  outDir?: string;
  baseUrl: string;
  timeoutMs: number;
  help: boolean;
}

export interface FixtureValidation {
  fixture: FixtureKind;
  dataBytes: number;
  bodyBytes: number;
  games: number;
  rows: number;
  events: number;
  expectedDataBytes: number;
  expectedBodyBytes: number;
  expectedGames: number;
  expectedRows: number;
  ok: boolean;
}

export interface RunReport {
  generatedAt: string;
  mode: 'quick' | 'full';
  base: string;
  endpointBaseUrl: string;
  changedPaths: string[] | null;
  selectedChecks: CheckId[];
  overall: 'PASS' | 'FAIL';
  providerPrecheck: Omit<ProviderPrecheckSummary, 'token'> | null;
  learningMorning: LearningMorningProbeSummary | null;
  fixtures: FixtureValidation[];
  runs: Partial<Record<FixtureKind, LiveRunSummary>>;
  checks: CheckResult[];
  error?: string;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    mode: 'full',
    base: 'origin/main',
    baseUrl: DEFAULT_BASE_URL,
    timeoutMs: 300000,
    help: false,
  };
  let mode: 'quick' | 'full' | undefined;
  let checks: CheckId[] | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineValue = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const nextValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return value;
    };
    if (flag === '--help' || flag === '-h') {
      options.help = true;
      continue;
    }
    if (flag === '--mode') {
      const value = nextValue().toLowerCase();
      if (value !== 'quick' && value !== 'full') {
        throw new Error(`Invalid --mode '${value}'. Expected quick or full.`);
      }
      mode = value;
      continue;
    }
    if (flag === '--checks') {
      checks = parseCheckIds(nextValue());
      continue;
    }
    if (flag === '--base') {
      options.base = nextValue();
      continue;
    }
    if (flag === '--out') {
      options.outDir = nextValue();
      continue;
    }
    if (flag === '--url') {
      options.baseUrl = nextValue();
      continue;
    }
    if (flag === '--timeout-ms') {
      const value = Number(nextValue());
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error('--timeout-ms must be a positive number');
      }
      options.timeoutMs = Math.floor(value);
      continue;
    }
    throw new Error(`Unknown option: ${raw}`);
  }
  if (mode) options.mode = mode;
  if (checks) options.checks = checks;
  return options;
}

export function validateFixtures(): FixtureValidation[] {
  const results: FixtureValidation[] = [];
  for (const fixture of ['single', 'main'] as const) {
    const data = buildFixtureData(fixture);
    const body = buildRunBody(fixture);
    const eventIds = Array.isArray(body.eventIds) ? (body.eventIds as string[]) : [];
    const stats = fixtureStats(data, eventIds.length);
    const bodyBytes = utf8Bytes(JSON.stringify(body));
    const expected = FIXTURE_EXPECTATIONS[fixture];
    results.push({
      fixture,
      dataBytes: stats.bytes,
      bodyBytes,
      games: stats.games,
      rows: stats.uniqueRows,
      events: stats.events,
      expectedDataBytes: expected.dataBytes,
      expectedBodyBytes: expected.bodyBytes,
      expectedGames: expected.games,
      expectedRows: expected.rows,
      ok:
        stats.bytes === expected.dataBytes &&
        bodyBytes === expected.bodyBytes &&
        stats.games === expected.games &&
        stats.uniqueRows === expected.rows &&
        eventIds.length === expected.events,
    });
  }
  return results;
}

export function gitChangedPaths(
  base: string,
  cwd: string
): { paths: string[]; error?: string } {
  try {
    const tracked = execFileSync('git', ['diff', '--name-only', base], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const paths = Array.from(
      new Set(
        [...tracked.split(/\r?\n/), ...untracked.split(/\r?\n/)]
          .map((line) => line.trim())
          .filter(Boolean)
      )
    );
    return { paths };
  } catch (err: any) {
    const detail = String(err?.stderr || err?.message || err).trim();
    return { paths: [], error: detail || 'git diff failed' };
  }
}

function neededFixtures(checkIds: readonly CheckId[]): FixtureKind[] {
  const set = new Set<FixtureKind>();
  for (const id of checkIds) {
    for (const fixture of getCheck(id).fixtures) set.add(fixture);
  }
  return (['main', 'single'] as const).filter((fixture) => set.has(fixture));
}

function skipResult(id: CheckId, reason: string): CheckResult {
  const definition = getCheck(id);
  return {
    id,
    title: definition.title,
    status: 'SKIP',
    reason,
    assertions: [],
    notes: [],
    fixtures: definition.fixtures,
  };
}

function stripToken(precheck: ProviderPrecheckSummary): Omit<ProviderPrecheckSummary, 'token'> {
  const { token: _token, ...safe } = precheck;
  return safe;
}

interface LiveRunResult {
  summary: LiveRunSummary;
  raw: string;
}

async function runLiveFixture(options: {
  fixture: FixtureKind;
  baseUrl: string;
  token: string;
  timeoutMs: number;
  outDir: string;
}): Promise<LiveRunResult> {
  const { fixture, baseUrl, token, timeoutMs, outDir } = options;
  const body = JSON.stringify(buildRunBody(fixture));
  const url = `${baseUrl.replace(/\/+$/, '')}/stream`;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let raw = '';
  let httpStatus = 0;
  let transportError: string | undefined;
  let workflowId: string | null = null;
  let buildId: string | null = null;
  let bodyBytes: string | null = null;
  let manualOddsNote: string | null = null;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`,
        'X-Cache-Bypass': '1',
      },
      body,
      signal: controller.signal,
    });
    httpStatus = res.status;
    workflowId = res.headers.get('x-workflow-id');
    buildId = res.headers.get('x-duelodds-build-id');
    bodyBytes = res.headers.get('x-duelodds-body-bytes');
    manualOddsNote = res.headers.get('x-duelodds-manual-odds-note');
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } else {
      raw = await res.text();
    }
  } catch (err: any) {
    transportError =
      err?.name === 'AbortError'
        ? `request timeout after ${timeoutMs}ms`
        : err?.message
          ? String(err.message)
          : String(err);
  } finally {
    clearTimeout(timer);
  }

  const elapsedMs = Date.now() - started;
  const frames = parseSse(raw);
  const summary = extractSummary({
    fixture,
    raw,
    frames,
    httpStatus,
    elapsedMs,
    headers: {
      workflowId,
      buildId,
      bodyBytes,
      manualOddsNote,
    },
  });
  if (transportError) summary.transportError = transportError;
  writeFileSync(join(outDir, `${fixture}.sse`), raw, 'utf8');
  return { summary, raw };
}

function printHelp(): void {
  console.log(`Repeatable live verification harness for The Perfect Swarm

Usage:
  npm run live:verify -- --mode full
  npm run live:verify -- --mode quick [--base origin/main]
  npm run live:verify -- --mode quick --checks L39c,L41

Options:
  --mode quick|full     quick maps changed paths to checks; full runs all ${CHECK_IDS.length} checks (default: full)
  --checks L42,L39c     explicit check list (overrides mode/path selection)
  --base <ref>          git base ref for quick mode (default: origin/main)
  --out <dir>           output directory (default: .live-verify/<timestamp>)
  --url <base>          proxy/swarm base URL (default: ${DEFAULT_BASE_URL})
  --timeout-ms <ms>     per-fixture SSE request timeout (default: 300000)
  --help                show this help

Environment:
  Loads .env, ../DuelOdds/.env, ../DuelOdds/.env.e2e.
  Needs SUPABASE_URL (or VITE_SUPABASE_URL), VITE_SUPABASE_ANON_KEY
  (or SUPABASE_ANON_KEY), E2E_EMAIL, E2E_PASSWORD. Server provider keys stay
  on Render and are checked through /models/live; secrets are never printed.
`);
}

function printProviderPrecheck(precheck: ProviderPrecheckSummary): void {
  console.log('Provider precheck:');
  if (!precheck.authOk || precheck.globalError) {
    console.log(`  FAIL global - ${precheck.globalError || 'authentication failed'}`);
  }
  for (const result of precheck.providers) {
    console.log(`  ${formatProviderPrecheckLine(result)}`);
  }
  console.log(`Provider precheck overall: ${precheck.overall}`);
}

function printReport(report: RunReport, outputDir: string): void {
  console.log('\n=== Live verification results ===');
  console.log(`Mode: ${report.mode}`);
  if (report.mode === 'quick') {
    const changed = report.changedPaths ? `${report.changedPaths.length} changed` : 'no changed paths';
    console.log(`Quick base: ${report.base} (${changed})`);
  }
  console.log(
    `Checks selected (${report.selectedChecks.length}): ${report.selectedChecks.join(', ') || '(none)'}`
  );
  const skipped = report.checks.filter((item) => item.status === 'SKIP');
  console.log(`Checks skipped (${skipped.length}):`);
  for (const item of skipped) {
    console.log(`  SKIP ${item.id} - ${item.title} :: ${item.reason || 'skipped'}`);
  }
  const runEntries = Object.entries(report.runs);
  if (runEntries.length > 0) {
    console.log('Live runs:');
    for (const [fixture, run] of runEntries) {
      const degraded = run?.degraded?.length ? run.degraded.join(',') : '[]';
      console.log(
        `  ${fixture}: workflow=${run?.workflowId ?? 'none'} status=${run?.status || 'none'} partial=${String(run?.partial ?? false)} degraded=${degraded} elapsed=${run?.elapsedMs ?? 0}ms`
      );
    }
  }
  const ran = report.checks.filter((item) => item.status !== 'SKIP');
  console.log(`Checks run (${ran.length}):`);
  for (const item of ran) {
    const notes = item.notes.length > 0 ? ` [${item.notes.join('; ')}]` : '';
    console.log(`  ${item.status} ${item.id} - ${item.title}${notes}`);
    if (item.status === 'FAIL') {
      const failed = item.assertions.filter((entry) => !entry.ok);
      for (const entry of failed) {
        console.log(`      - ${entry.name}${entry.detail ? `: ${entry.detail}` : ''}`);
      }
    }
  }
  if (report.error) console.log(`Error: ${report.error}`);
  console.log(`Overall: ${report.overall}`);
  console.log(`Artifacts: ${outputDir} (raw SSE + summary.json)`);
}

function writeReport(outputDir: string, report: RunReport): void {
  writeFileSync(join(outputDir, 'summary.json'), JSON.stringify(report, null, 2), 'utf8');
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  const repoRoot = process.cwd();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputDir = resolve(repoRoot, options.outDir || join('.live-verify', timestamp));
  mkdirSync(outputDir, { recursive: true });

  const env = loadEnvFiles(repoRoot);
  const baseUrl =
    options.baseUrl === DEFAULT_BASE_URL && env.LIVE_VERIFY_BASE_URL
      ? env.LIVE_VERIFY_BASE_URL
      : options.baseUrl;

  const fixtures = validateFixtures();
  const badFixture = fixtures.find((item) => !item.ok);
  if (badFixture) {
    const report: RunReport = {
      generatedAt: new Date().toISOString(),
      mode: options.mode,
      base: options.base,
      endpointBaseUrl: baseUrl,
      changedPaths: null,
      selectedChecks: [],
      overall: 'FAIL',
      providerPrecheck: null,
      learningMorning: null,
      fixtures,
      runs: {},
      checks: [],
      error: `Fixture preflight failed for ${badFixture.fixture}`,
    };
    writeReport(outputDir, report);
    printReport(report, outputDir);
    return 1;
  }

  let selectedChecks: CheckId[] = [];
  let changedPaths: string[] | null = null;
  let quickSelectionError: string | undefined;
  const skippedReasons = new Map<CheckId, string>();

  if (options.checks && options.checks.length > 0) {
    selectedChecks = options.checks;
    for (const id of CHECK_IDS) {
      if (!selectedChecks.includes(id)) skippedReasons.set(id, 'not selected by --checks');
    }
  } else if (options.mode === 'full') {
    selectedChecks = [...CHECK_IDS];
  } else {
    const diff = gitChangedPaths(options.base, repoRoot);
    if (diff.error) {
      quickSelectionError = `quick mode: git diff failed: ${diff.error}`;
      for (const id of CHECK_IDS) skippedReasons.set(id, quickSelectionError);
    } else {
      changedPaths = diff.paths;
      selectedChecks = checksForPaths(diff.paths);
      const quickReason =
        diff.paths.length === 0
          ? `quick mode: no changed paths against ${options.base}`
          : `quick mode: no changed path matched ${options.base}`;
      for (const id of CHECK_IDS) {
        if (!selectedChecks.includes(id)) skippedReasons.set(id, quickReason);
      }
    }
  }

  const baseReport: Omit<RunReport, 'overall' | 'checks' | 'providerPrecheck'> = {
    generatedAt: new Date().toISOString(),
    mode: options.mode,
    base: options.base,
    endpointBaseUrl: baseUrl,
    changedPaths,
    selectedChecks,
    learningMorning: null,
    fixtures,
    runs: {},
  };

  if (quickSelectionError) {
    const report: RunReport = {
      ...baseReport,
      overall: 'FAIL',
      providerPrecheck: null,
      checks: CHECK_IDS.map((id) => skipResult(id, skippedReasons.get(id) || quickSelectionError!)),
      error: quickSelectionError,
    };
    writeReport(outputDir, report);
    printReport(report, outputDir);
    return 1;
  }

  if (selectedChecks.length === 0) {
    const reason =
      skippedReasons.get(CHECK_IDS[0]!) || `quick mode: no changed paths against ${options.base}`;
    const report: RunReport = {
      ...baseReport,
      overall: 'PASS',
      providerPrecheck: null,
      checks: CHECK_IDS.map((id) => skipResult(id, reason)),
    };
    writeReport(outputDir, report);
    printReport(report, outputDir);
    return 0;
  }

  console.log(`Mode: ${options.mode}`);
  if (options.mode === 'quick') {
    console.log(
      `Quick base: ${options.base} | changed paths: ${changedPaths?.length ?? 0} | selected: ${
        selectedChecks.join(', ') || '(none)'
      }`
    );
  } else {
    console.log(`Full regression selected: ${selectedChecks.join(', ')}`);
  }

  const precheck = await runProviderPrecheck({
    env,
    baseUrl,
    timeoutMs: 20000,
  });
  const safePrecheck = stripToken(precheck);
  printProviderPrecheck(precheck);

  if (!precheck.authOk || precheck.overall === 'FAIL' || !precheck.token) {
    const skipReason = precheck.globalError
      ? `provider precheck/auth failed: ${precheck.globalError}`
      : 'provider precheck failed (all providers unreachable or auth/proxy failure)';
    const report: RunReport = {
      ...baseReport,
      overall: 'FAIL',
      providerPrecheck: safePrecheck,
      learningMorning: null,
      checks: CHECK_IDS.map((id) =>
        selectedChecks.includes(id)
          ? skipResult(id, skipReason)
          : skipResult(id, skippedReasons.get(id) || 'not selected')
      ),
      error: skipReason,
    };
    writeReport(outputDir, report);
    printReport(report, outputDir);
    return 1;
  }
  if (precheck.overall === 'WARN') {
    console.log('Provider precheck WARN: partial provider outage; live runs continue.');
  }

  let learningMorning: LearningMorningProbeSummary | null = null;
  if (selectedChecks.includes('L76')) {
    console.log('\nRunning learning/morning live probes...');
    learningMorning = await probeLearningMorning({
      baseUrl,
      token: precheck.token,
      env,
      timeoutMs: 20000,
    });
  }

  const runs: Partial<Record<FixtureKind, LiveRunSummary>> = {};
  for (const fixture of neededFixtures(selectedChecks)) {
    console.log(`\nRunning live ${fixture} fixture...`);
    const { summary } = await runLiveFixture({
      fixture,
      baseUrl,
      token: precheck.token,
      timeoutMs: options.timeoutMs,
      outDir: outputDir,
    });
    runs[fixture] = summary;
    console.log(
      `  ${fixture}: workflow=${summary.workflowId ?? 'none'} http=${summary.httpStatus} status=${
        summary.status || 'none'
      } elapsed=${summary.elapsedMs}ms${summary.transportError ? ` error=${summary.transportError}` : ''}`
    );
  }

  const input: CheckInput = {
    main: runs.main,
    single: runs.single,
    learningMorning: learningMorning ?? undefined,
  };
  const results: CheckResult[] = CHECK_IDS.map((id) => {
    if (!selectedChecks.includes(id)) {
      return skipResult(id, skippedReasons.get(id) || 'not selected');
    }
    return evaluateCheck(getCheck(id), input);
  });
  const selectedResults = results.filter((item) => selectedChecks.includes(item.id));
  const overall: 'PASS' | 'FAIL' = selectedResults.every((item) => item.status === 'PASS')
    ? 'PASS'
    : 'FAIL';

  const report: RunReport = {
    ...baseReport,
    generatedAt: new Date().toISOString(),
    overall,
    providerPrecheck: safePrecheck,
    learningMorning,
    runs,
    checks: results,
  };
  writeReport(outputDir, report);
  printReport(report, outputDir);
  return overall === 'PASS' ? 0 : 1;
}

const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
const isDirectRun =
  import.meta.url === entryUrl ||
  String(process.argv[1] || '')
    .replace(/\\/g, '/')
    .endsWith('/scripts/live-verify/run.ts');

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: any) => {
      console.error(`live-verify error: ${err?.message ? String(err.message) : String(err)}`);
      process.exitCode = 1;
    });
}
