import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { adaptShadowSnapshot, ShadowSnapshotError } from './adapter.ts';
import { runShadowSwarm, writeShadowReport } from './run.ts';
import { SHADOW_DAILY_PARLAY_LEGS } from './contracts.ts';
import { loadLessonsDocument } from './lessons.ts';
import {
  assertDateString,
  assertPickNotLocked,
  buildLockedPick,
  buildNoPlayPick,
  dateDirFor,
  lockDailyPick,
  pickPathFor,
} from './daily.ts';
import { runDailyComparison } from './comparison.ts';
import {
  gradeDailyPick,
  gradePathFor,
  readLockedPickFile,
  ShadowOutcomeError,
} from './grade.ts';
import { auditDailyPick } from './audit.ts';
import { restoreLearningState } from '../../src/swarm/server/learningState.ts';
import { hydrateFromOutcomeRecords } from '../../src/swarm/feedback/probabilityCalibration.ts';
import { globalFeedbackEngine } from '../../src/swarm/feedback.ts';
import type { ShadowRunReport } from './types.ts';

const SHADOW_CALIBRATION_APP_ID = process.env.SHADOW_CALIBRATION_APP_ID?.trim() || 'duelodds';

async function restoreShadowCalibrationState(): Promise<void> {
  await restoreLearningState();
  const outcomes = globalFeedbackEngine.getKnowledgeRepository().queryOutcomes({
    appId: SHADOW_CALIBRATION_APP_ID,
    limit: 500,
  });
  hydrateFromOutcomeRecords(SHADOW_CALIBRATION_APP_ID, outcomes as any);
}

type Mode = 'run' | 'pick' | 'grade' | 'audit' | 'compare' | 'no-play';

interface CliArgs {
  mode: Mode;
  snapshot?: string;
  out?: string;
  timeoutMs?: number;
  help: boolean;
  lessons?: string;
  date?: string;
  runsDir: string;
  pick?: string;
  grade?: string;
  outcomes?: string;
  retryPending: boolean;
  betId?: string;
  reason?: string;
  skipCompare: boolean;
}

const MODES = new Set<Mode>(['run', 'pick', 'grade', 'audit', 'compare', 'no-play']);

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    mode: 'run',
    help: false,
    runsDir: 'shadow-runs',
    retryPending: false,
    skipCompare: false,
  };
  let start = 0;
  if (argv[0] && MODES.has(argv[0] as Mode)) {
    args.mode = argv[0] as Mode;
    start = 1;
  }
  const nextValue = (index: number, flag: string): string => {
    const value = argv[index];
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };
  for (let i = start; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--snapshot') {
      args.snapshot = nextValue(++i, arg);
    } else if (arg.startsWith('--snapshot=')) {
      args.snapshot = arg.slice('--snapshot='.length);
    } else if (arg === '--out') {
      args.out = nextValue(++i, arg);
    } else if (arg.startsWith('--out=')) {
      args.out = arg.slice('--out='.length);
    } else if (arg === '--timeout-ms') {
      const value = Number(nextValue(++i, arg));
      if (Number.isFinite(value) && value > 0) args.timeoutMs = value;
    } else if (arg.startsWith('--timeout-ms=')) {
      const value = Number(arg.slice('--timeout-ms='.length));
      if (Number.isFinite(value) && value > 0) args.timeoutMs = value;
    } else if (arg === '--lessons') {
      args.lessons = nextValue(++i, arg);
    } else if (arg.startsWith('--lessons=')) {
      args.lessons = arg.slice('--lessons='.length);
    } else if (arg === '--date') {
      args.date = nextValue(++i, arg);
    } else if (arg.startsWith('--date=')) {
      args.date = arg.slice('--date='.length);
    } else if (arg === '--runs-dir') {
      args.runsDir = nextValue(++i, arg);
    } else if (arg.startsWith('--runs-dir=')) {
      args.runsDir = arg.slice('--runs-dir='.length);
    } else if (arg === '--pick') {
      args.pick = nextValue(++i, arg);
    } else if (arg.startsWith('--pick=')) {
      args.pick = arg.slice('--pick='.length);
    } else if (arg === '--grade') {
      args.grade = nextValue(++i, arg);
    } else if (arg.startsWith('--grade=')) {
      args.grade = arg.slice('--grade='.length);
    } else if (arg === '--outcomes') {
      args.outcomes = nextValue(++i, arg);
    } else if (arg.startsWith('--outcomes=')) {
      args.outcomes = arg.slice('--outcomes='.length);
    } else if (arg === '--retry-pending') {
      args.retryPending = true;
    } else if (arg === '--bet-id') {
      args.betId = nextValue(++i, arg);
    } else if (arg.startsWith('--bet-id=')) {
      args.betId = arg.slice('--bet-id='.length);
    } else if (arg === '--reason') {
      args.reason = nextValue(++i, arg);
    } else if (arg.startsWith('--reason=')) {
      args.reason = arg.slice('--reason='.length);
    } else if (arg === '--skip-compare') {
      args.skipCompare = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function usage(): string {
  return [
    'Shadow Swarm pilot: seats, daily pick lock, grading, and audit.',
    '',
    'Usage:',
    '  npm run shadow:swarm -- [run] --snapshot <path> [--out <dir>] [--date <YYYY-MM-DD>] [--lessons <path>] [--timeout-ms <ms>]',
    '  npm run shadow:swarm -- pick --snapshot <path> --date <YYYY-MM-DD> [--runs-dir <dir>] [--lessons <path>] [--timeout-ms <ms>] [--bet-id <id>] [--skip-compare]',
    '  npm run shadow:swarm -- no-play --date <YYYY-MM-DD> --reason <text> [--runs-dir <dir>] [--lessons <path>]',
    '  npm run shadow:swarm -- compare --date <YYYY-MM-DD> [--runs-dir <dir>] [--bet-id <id>] [--out <comparison.json>]',
    '  npm run shadow:swarm -- compare --pick <pick.json> [--bet-id <id>] [--out <comparison.json>]',
    '  npm run shadow:swarm -- grade --date <YYYY-MM-DD> --outcomes <path> [--runs-dir <dir>] [--retry-pending]',
    '  npm run shadow:swarm -- grade --pick <pick.json> --outcomes <path> [--retry-pending] [--out <grade.json>]',
    '  npm run shadow:swarm -- audit --date <YYYY-MM-DD> --lessons <path> [--runs-dir <dir>] [--out <audit.json>]',
    '  npm run shadow:swarm -- audit --pick <pick.json> --grade <grade.json> --lessons <path> [--out <audit.json>]',
    '',
    'Options:',
    '  --snapshot <path>   Exported snapshot ({ request_body }) or raw TPS request ({ task, data }) JSON (run/pick)',
    '  --out <dir|file>    Run mode: report directory (default .shadow-swarm). Grade/audit/compare: output JSON override.',
    '  --lessons <path>    Jarvis lessons markdown (Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md on TBro)',
    '  --date <YYYY-MM-DD> Daily slate date (run/pick); pick/grade/audit read/write <runs-dir>/<date>/',
    '  --runs-dir <dir>    Daily records root (default shadow-runs)',
    '  --pick <path>       Explicit pick.json override for grade/audit',
    '  --grade <path>      Explicit grade.json override for audit',
    '  --outcomes <path>   Outcomes JSON contract for grade (required)',
    '  --retry-pending     Re-run grading for pending late games (idempotent; increments attempts)',
    '  --bet-id <id>       Actual swarm bet/recommendation id for post-lock comparison (auto-find if omitted)',
    '  --reason <text>     Required no-play reason for no-play mode',
    '  --skip-compare      Skip automatic post-lock comparison after pick mode locks',
    '  --timeout-ms <ms>   Per-seat time budget (default 900000 proposers, 360000 critic/manager)',
    '  --help              Show this help',
  ].join('\n');
}

function printCriticAuditLines(report: ShadowRunReport): void {
  const critic = report.seats.find((seat) => seat.seat === 'critic');
  const digest = critic?.criticRequest;
  if (digest) {
    console.log(
      `critic-request: source=${digest.source} provider=${digest.provider} model=${digest.model} maxTokens=${digest.maxTokens ?? 'none'} digest=${digest.shortDigest} bytes=${digest.bodyBytes} format=${digest.responseFormatType ?? 'none'}/${digest.responseFormatName ?? 'none'}/strict=${String(digest.responseFormatStrict ?? false)} schemaSha256=${(digest.responseSchemaSha256 || 'none').slice(0, 16)} taskRows=${digest.taskRows.join(',') || 'none'} taskPresent=${digest.taskPresent} verdictFormat=${digest.verdictOutputFormatPresent} legacyFormat=${digest.legacyScorecardFormatPresent} enumeratedSystem=${digest.enumeratedSystemInstruction} systemSha256=${digest.systemPrompt.sha256.slice(0, 16)} userSha256=${digest.userPrompt.sha256.slice(0, 16)}`
    );
  }
  if (critic?.answeredBy) {
    console.log(
      `critic-answer: source=${critic.answeredBy.source} provider=${critic.answeredBy.provider} model=${critic.answeredBy.model} tried=${(critic.triedCriticSeats || [])
        .map((trial) => `${trial.provider}/${trial.model}:${trial.status}(${trial.attempts})`)
        .join(' -> ') || 'none'}`
    );
  }
  if (critic?.coercedFromLegacy) {
    console.log('critic-coercion: legacy picks matched enumerated cited rows and were coerced to ordered verdicts');
  }
}

function printRunSummary(report: ShadowRunReport, outPath: string): void {
  console.log(`shadow-swarm ${report.runId} | snapshot ${report.snapshotId ?? '(none)'} | input ${report.inputKind}`);
  if (report.freshness) {
    console.log(
      `freshness: referenceTime=${report.freshness.referenceTime ?? 'unavailable'} threshold=${report.freshness.thresholdMinutes}m rows=${report.freshness.rowsInBoard} stale=${report.freshness.droppedForFreshness} ageUnavailable=${report.freshness.ageUnavailableRows}`
    );
  }
  if (report.lessons?.provided) {
    console.log(
      `lessons: version ${report.lessons.version} | ${report.lessons.ruleCount} rule(s), ${report.lessons.observationCount} observation(s) | applied to ${report.lessons.promptSeats.join(', ') || '(none)'}`
    );
  }
  for (const seat of report.seats) {
    const providerModel = seat.provider && seat.model ? `${seat.provider} / ${seat.model}` : '(not called)';
    const extra = seat.error ? ` | error: ${seat.error}` : seat.repaired ? ' | repaired' : '';
    console.log(
      `  ${seat.order}. ${seat.seat} ${seat.role} [${seat.status}] ${providerModel} (${seat.durationMs}ms)${extra}`
    );
    if (seat.fit) {
      console.log(
        `  seat-fit ${seat.seat}: strategy=${seat.fit.strategy} droppedBlocks=${seat.fit.droppedBlocks.join(',') || 'none'} pages=${seat.fit.pages} originalChars=${seat.fit.originalChars} sentChars=${seat.fit.sentChars}`
      );
    }
  }
  printCriticAuditLines(report);
  for (const provider of report.providerReport?.providers || []) {
    if (provider.calls === 0 && provider.capHits === 0 && provider.cooldowns.length === 0 && provider.status === 'active') continue;
    const cooldowns = provider.cooldowns.map((c) => `${c.scope}:${c.model || provider.provider}=${c.reason}`).join(',') || 'none';
    console.log(
      `  provider ${provider.provider} [${provider.statusLabel}] calls=${provider.calls} capHits=${provider.capHits} cooldowns=${cooldowns}`
    );
  }
  if (report.consensus) {
    const verdicts = report.consensus.criticVerdictCounts;
    const verdictCounts = verdicts
      ? ` verdicts=${verdicts.approve}/${verdicts.veto}/${verdicts.risk}`
      : '';
    const reasonCounts = Object.entries(report.consensus.criticBlanketVetoReasonCounts || {})
      .map(([reason, count]) => `${reason}:${count}`)
      .join(',');
    const reasons = reasonCounts ? ` vetoReasons=${reasonCounts}` : '';
    const adjustments = report.consensus.criticLineGuardAdjustments?.length
      ? ` lineGuardAdjustments=${report.consensus.criticLineGuardAdjustments.length}`
      : '';
    console.log(
      `consensus: overlap=${report.consensus.overlap} level=${report.consensus.level} reason=${report.consensus.reason} approved=${report.consensus.approvedRowIds.join(',') || 'none'} approvedCount=${report.consensus.approvedRowCount ?? report.consensus.approvedRowIds.length} managerLegs=${report.consensus.managerSelectedLegCount ?? 0} targetLegs=${report.consensus.targetLegCount ?? 'none'}${report.consensus.legCountReason ? ` legCountReason=${report.consensus.legCountReason}` : ''} outcome=${report.consensus.managerOutcome}${report.consensus.noPlayCause ? ` noPlayCause=${report.consensus.noPlayCause}` : ''}${report.consensus.noPlayReason ? ` noPlayReason=${report.consensus.noPlayReason}` : ''}${verdictCounts}${reasons}${adjustments}`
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

async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  const resolved = path.resolve(filePath);
  try {
    const text = await readFile(resolved, 'utf8');
    return JSON.parse(text);
  } catch (err: any) {
    throw new Error(`Could not read ${label} JSON at ${resolved}: ${err?.message || err}`);
  }
}

async function runMode(args: CliArgs): Promise<void> {
  if (!args.snapshot) throw new Error('Missing required --snapshot <path>');
  if (args.date) assertDateString(args.date);
  const now = new Date();
  const input = await readJsonFile(args.snapshot, 'snapshot');
  let snapshot;
  try {
    snapshot = adaptShadowSnapshot(input);
  } catch (err: any) {
    if (err instanceof ShadowSnapshotError) throw new Error(`Snapshot error: ${err.message}`);
    throw err;
  }
  const lessons = args.lessons ? await loadLessonsDocument(args.lessons) : null;
  await restoreShadowCalibrationState();
  const report = await runShadowSwarm(snapshot, {
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    lessons,
    targetLegs: SHADOW_DAILY_PARLAY_LEGS,
    calibrationAppId: SHADOW_CALIBRATION_APP_ID,
    now,
    slateDate: args.date,
  });
  const outPath = await writeShadowReport(report, args.out || '.shadow-swarm');
  printRunSummary(report, outPath);
  if (report.finalStatus === 'failed') process.exitCode = 1;
}

async function pickMode(args: CliArgs): Promise<void> {
  if (!args.snapshot) throw new Error('Missing required --snapshot <path> for pick');
  if (!args.date) throw new Error('Missing required --date <YYYY-MM-DD> for pick');
  assertDateString(args.date);
  const runsDir = path.resolve(args.runsDir);
  await assertPickNotLocked(runsDir, args.date);
  const input = await readJsonFile(args.snapshot, 'snapshot');
  let snapshot;
  try {
    snapshot = adaptShadowSnapshot(input);
  } catch (err: any) {
    if (err instanceof ShadowSnapshotError) throw new Error(`Snapshot error: ${err.message}`);
    throw err;
  }
  const lessons = args.lessons ? await loadLessonsDocument(args.lessons) : null;
  await restoreShadowCalibrationState();
  const runNow = new Date();
  const report = await runShadowSwarm(snapshot, {
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    lessons,
    targetLegs: SHADOW_DAILY_PARLAY_LEGS,
    calibrationAppId: SHADOW_CALIBRATION_APP_ID,
    now: runNow,
    slateDate: args.date,
  });
  const reportPath = await writeShadowReport(report, dateDirFor(runsDir, args.date));
  printCriticAuditLines(report);
  const lockNow = new Date();
  const pick = buildLockedPick({
    report,
    snapshot,
    date: args.date,
    lessons,
    reportFile: reportPath,
    now: lockNow,
  });
  const { pickPath, logPath } = await lockDailyPick({
    runsDir,
    date: args.date,
    pick,
    lessonsPath: args.lessons || null,
  });
  console.log(
    `shadow-swarm pick | ${pick.date} | ${pick.snapshotId ?? '(no snapshot id)'} | status: ${pick.status.toUpperCase()}`
  );
  if (pick.status === 'locked') {
    console.log(
      `legs: ${pick.legs.map((leg) => `${leg.rowId} ${leg.optionText}`).join(' + ')}`
    );
    console.log(
      `stake: ${pick.stake.units}u (${pick.stake.source}) | confidence: ${pick.confidence} (${pick.confidenceSource}) | citations: ${pick.lessonCitations.map((c) => c.id).join(', ') || '(none)'}`
    );
  } else {
    console.log(`no-play: ${pick.noPlayReason || pick.reasoning}`);
  }
  console.log(`pick: ${pickPath}`);
  console.log(`log: ${logPath}`);
  console.log(`report: ${reportPath}`);
  if (args.skipCompare) {
    console.log('comparison: skipped (--skip-compare)');
    return;
  }
  // Comparison runs only after pick.json is locked; it never feeds back into prompts.
  const { comparison, comparisonPath } = await runDailyComparison({
    pickPath,
    date: pick.date,
    betId: args.betId ?? null,
  });
  console.log(
    `comparison: ${comparisonPath} | status: ${comparison.status}${
      comparison.legComparison.sameCount || comparison.actualSwarm
        ? ` | same legs ${comparison.legComparison.sameCount}, shadow-only ${comparison.legComparison.shadowOnlyCount}, actual-only ${comparison.legComparison.actualOnlyCount}`
        : ''
    }`
  );
}

async function noPlayMode(args: CliArgs): Promise<void> {
  if (!args.date) throw new Error('Missing required --date <YYYY-MM-DD> for no-play');
  assertDateString(args.date);
  if (!args.reason || !args.reason.trim()) {
    throw new Error('Missing required --reason <text> for no-play');
  }
  const runsDir = path.resolve(args.runsDir);
  await assertPickNotLocked(runsDir, args.date);
  const lessons = args.lessons ? await loadLessonsDocument(args.lessons) : null;
  const pick = buildNoPlayPick({ date: args.date, reason: args.reason, lessons });
  const { pickPath, logPath } = await lockDailyPick({
    runsDir,
    date: args.date,
    pick,
    lessonsPath: args.lessons || null,
  });
  console.log(`shadow-swarm no-play | ${pick.date} | ${pick.pickId} | reason: ${pick.noPlayReason}`);
  console.log(`pick: ${pickPath}`);
  console.log(`log: ${logPath}`);
}

async function compareMode(args: CliArgs): Promise<void> {
  const pickPath = await resolvePickPath(args);
  const pick = await readLockedPickFile(pickPath);
  const date = args.date || pick.date;
  const { comparison, comparisonPath } = await runDailyComparison({
    pickPath,
    date,
    betId: args.betId ?? null,
    outPath: args.out ?? null,
  });
  console.log(
    `shadow-swarm compare | ${comparison.date} | ${comparison.pickId} | status: ${comparison.status} | same legs: ${comparison.legComparison.sameCount} | shadow-only: ${comparison.legComparison.shadowOnlyCount} | actual-only: ${comparison.legComparison.actualOnlyCount}`
  );
  console.log(comparison.comparisonObservation);
  console.log(`comparison: ${comparisonPath}`);
}

async function resolvePickPath(args: CliArgs): Promise<string> {
  if (args.pick) return path.resolve(args.pick);
  if (!args.date) throw new Error('Missing --date <YYYY-MM-DD> (or --pick <path>)');
  assertDateString(args.date);
  return pickPathFor(args.runsDir, args.date);
}

async function gradeMode(args: CliArgs): Promise<void> {
  if (!args.outcomes) throw new Error('Missing required --outcomes <path> for grade');
  const pickPath = await resolvePickPath(args);
  const pick = await readLockedPickFile(pickPath);
  const { grade, gradePath } = await gradeDailyPick({
    pickPath,
    outcomesPath: args.outcomes,
    outPath: args.out,
    retryPending: args.retryPending,
  });
  console.log(
    `shadow-swarm grade | ${pick.date} | ${pick.pickId} | parlay: ${grade.parlayResult} | pending legs: ${grade.pendingLegs.join(', ') || '(none)'} | attempts: ${grade.attempts}`
  );
  for (const leg of grade.legs) {
    console.log(
      `  ${leg.rowId} ${leg.optionText} => ${leg.result} (${leg.reason})${leg.clvPercent !== null ? ` | CLV ${leg.clvPercent}%` : ''}`
    );
  }
  console.log(`grade: ${gradePath}`);
}

async function auditMode(args: CliArgs): Promise<void> {
  if (!args.lessons) throw new Error('Missing required --lessons <path> for audit');
  const pickPath = await resolvePickPath(args);
  await readLockedPickFile(pickPath);
  const gradePath = args.grade ? path.resolve(args.grade) : gradePathFor(pickPath);
  const { audit, auditPath, lessonsPath } = await auditDailyPick({
    pickPath,
    gradePath,
    lessonsPath: args.lessons,
    outPath: args.out,
  });
  console.log(
    `shadow-swarm audit | ${audit.date} | ${audit.pickId} | result: ${audit.result.parlayResult} | process: ${audit.processVsLuck.label} | CLV: ${audit.clv.available ? `${audit.clv.averageClvPercent}%` : 'n/a'} | rules updated: ${audit.lessonsUpdate.ruleUpdates.filter((u) => u.counted).map((u) => u.ruleId).join(', ') || '(none)'}`
  );
  console.log(`audit: ${auditPath}`);
  console.log(`lessons: ${lessonsPath}`);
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
  try {
    if (args.mode === 'run') await runMode(args);
    else if (args.mode === 'pick') await pickMode(args);
    else if (args.mode === 'grade') await gradeMode(args);
    else if (args.mode === 'no-play') await noPlayMode(args);
    else if (args.mode === 'compare') await compareMode(args);
    else await auditMode(args);
  } catch (err: any) {
    const prefix = err instanceof ShadowOutcomeError ? 'Outcomes error' : 'shadow-swarm failed';
    console.error(`${prefix}: ${err?.message || err}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`shadow-swarm failed: ${err?.message || err}`);
  process.exitCode = 1;
});
