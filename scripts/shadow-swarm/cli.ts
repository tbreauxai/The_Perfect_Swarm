import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { adaptShadowSnapshot, ShadowSnapshotError } from './adapter.ts';
import { DEFAULT_SHADOW_TIMEOUT_MS, runShadowSwarm, writeShadowReport } from './run.ts';
import type { ShadowRunReport } from './types.ts';

interface CliArgs {
  snapshot?: string;
  out: string;
  timeoutMs: number;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { out: '.shadow-swarm', timeoutMs: DEFAULT_SHADOW_TIMEOUT_MS, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--snapshot') {
      args.snapshot = argv[++i];
    } else if (arg.startsWith('--snapshot=')) {
      args.snapshot = arg.slice('--snapshot='.length);
    } else if (arg === '--out') {
      args.out = argv[++i] || args.out;
    } else if (arg.startsWith('--out=')) {
      args.out = arg.slice('--out='.length);
    } else if (arg === '--timeout-ms') {
      const value = Number(argv[++i]);
      if (Number.isFinite(value) && value > 0) args.timeoutMs = value;
    } else if (arg.startsWith('--timeout-ms=')) {
      const value = Number(arg.slice('--timeout-ms='.length));
      if (Number.isFinite(value) && value > 0) args.timeoutMs = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function usage(): string {
  return [
    'Usage: npm run shadow:swarm -- --snapshot <path> [--out <dir>] [--timeout-ms <ms>]',
    '',
    'Runs the shadow swarm seats (a1 Quant + a2 Market in parallel -> Risk Critic -> Manager)',
    'against an exported DuelOdds snapshot JSON or a raw TPS request JSON, and writes one JSON report.',
    '',
    'Options:',
    '  --snapshot <path>   Exported snapshot ({ request_body }) or raw request ({ task, data }) JSON file (required)',
    '  --out <dir>         Output directory (default: .shadow-swarm)',
    '  --timeout-ms <ms>   Overall run timeout (default: 240000)',
    '  --help              Show this help',
  ].join('\n');
}

function printSummary(report: ShadowRunReport, outPath: string): void {
  console.log(`shadow-swarm ${report.runId} | snapshot ${report.snapshotId ?? '(none)'} | input ${report.inputKind}`);
  for (const seat of report.seats) {
    const providerModel = seat.provider && seat.model ? `${seat.provider} / ${seat.model}` : '(not called)';
    const extra = seat.error ? ` | error: ${seat.error}` : seat.repaired ? ' | repaired' : '';
    console.log(
      `  ${seat.order}. ${seat.seat} ${seat.role} [${seat.status}] ${providerModel} (${seat.durationMs}ms)${extra}`
    );
  }
  const picks = Array.isArray((report.finalManagerResult as any)?.picks)
    ? (report.finalManagerResult as any).picks
    : [];
  const pickRows = picks
    .map((pick: any) => (typeof pick === 'string' ? pick : pick?.row || pick?.rowId || ''))
    .filter(Boolean)
    .slice(0, 8);
  console.log(
    `final: ${report.finalStatus} | picks: ${pickRows.length > 0 ? pickRows.join(', ') : '(none)'} | errors: ${report.errors.length}`
  );
  console.log(`report: ${outPath}`);
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err: any) {
    console.error(`Argument error: ${err?.message || err}`);
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  if (!args.snapshot) {
    console.error('Missing required --snapshot <path>');
    console.error(usage());
    process.exitCode = 1;
    return;
  }

  const snapshotPath = path.resolve(args.snapshot);
  let input: unknown;
  try {
    const text = await readFile(snapshotPath, 'utf8');
    input = JSON.parse(text);
  } catch (err: any) {
    console.error(`Could not read snapshot JSON at ${snapshotPath}: ${err?.message || err}`);
    process.exitCode = 1;
    return;
  }

  let snapshot;
  try {
    snapshot = adaptShadowSnapshot(input);
  } catch (err: any) {
    if (err instanceof ShadowSnapshotError) {
      console.error(`Snapshot error: ${err.message}`);
    } else {
      console.error(`Snapshot error: ${err?.message || err}`);
    }
    process.exitCode = 1;
    return;
  }

  const report = await runShadowSwarm(snapshot, { timeoutMs: args.timeoutMs });
  const outPath = await writeShadowReport(report, args.out);
  printSummary(report, outPath);
  if (report.finalStatus === 'failed') process.exitCode = 1;
}

main().catch((err) => {
  console.error(`shadow-swarm failed: ${err?.message || err}`);
  process.exitCode = 1;
});
