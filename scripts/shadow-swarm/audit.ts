import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  loadLessonsDocument,
  parseLessonsMarkdown,
  updateLessonsForAudit,
  writeLessonsTextSafely,
  type LessonRuleUpdateRecord,
  type ShadowLessonApplied,
} from './lessons.ts';
import type { ShadowLessonCitation, ShadowLockedPick } from './daily.ts';
import { gradePathFor, type ShadowGrade, type ShadowGradedLeg } from './grade.ts';
import { normalizeWinProbability, roundTo } from './daily.ts';
import {
  readComparisonSummaryForAudit,
  type ShadowAuditComparisonSummary,
} from './comparison.ts';

export interface ShadowAuditClvLeg {
  rowId: string;
  pickOddsAmerican: number | null;
  closingOddsAmerican: number | null;
  clvProbability: number | null;
  clvPercent: number | null;
}

export interface ShadowAuditClv {
  available: boolean;
  averageClvProbability: number | null;
  averageClvPercent: number | null;
  legs: ShadowAuditClvLeg[];
}

export interface ShadowProcessVsLuck {
  label: string;
  summary: string;
  heuristic: true;
}

export interface ShadowConfidenceBrier {
  confidence: number;
  winProbability: number | null;
  winProbabilitySource: string | null;
  outcomeScore: number | null;
  brier: number | null;
  available: boolean;
  reason: string | null;
  note: string;
}

export interface ShadowAudit {
  tool: 'shadow-swarm-audit';
  auditedAt: string;
  date: string;
  pickId: string;
  snapshotId: string | null;
  runId: string;
  result: {
    pickStatus: 'locked' | 'no_play';
    noPlayReason?: string;
    parlayResult: ShadowGrade['parlayResult'];
    legs: Array<{
      rowId: string;
      optionText: string;
      result: ShadowGradedLeg['result'];
      reason: string;
      oddsAmerican: number | null;
      clvPercent: number | null;
    }>;
    stakeUnits: number;
    confidence: number;
    gradeAttempts: number;
  };
  processVsLuck: ShadowProcessVsLuck;
  clv: ShadowAuditClv;
  dataThatDrovePick: {
    reasoning: string;
    legs: Array<{
      rowId: string;
      eventId: string | null;
      matchup: string | null;
      optionText: string;
      oddsAmerican: number | null;
    }>;
    citedLessons: ShadowLessonCitation[];
  };
  dataIgnored: string[];
  missingData: string[];
  confidenceBrier: ShadowConfidenceBrier;
  nextChanges: string[];
  lessonCitations: ShadowLessonCitation[];
  lessonsUpdate: {
    path: string;
    hashBefore: string;
    versionBefore: string;
    hashAfter: string;
    versionAfter: string;
    observationId: string;
    appliedRuleIds: string[];
    ruleUpdates: LessonRuleUpdateRecord[];
    unmatchedCitations: string[];
  };
  comparison?: ShadowAuditComparisonSummary | null;
  lockedPickFile: string;
  lockedPickHash: string;
  lockedPickUnmodified: true;
  gradeFile: string;
  auditFile?: string;
}

export function auditPathFor(pickPath: string): string {
  return path.join(path.dirname(path.resolve(pickPath)), 'audit.json');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function buildClv(legs: ShadowGradedLeg[]): ShadowAuditClv {
  const clvLegs: ShadowAuditClvLeg[] = legs.map((leg) => ({
    rowId: leg.rowId,
    pickOddsAmerican: leg.oddsAmerican,
    closingOddsAmerican: leg.closingOddsAmerican,
    clvProbability: leg.clvProbability,
    clvPercent: leg.clvPercent,
  }));
  const values = clvLegs
    .map((leg) => leg.clvProbability)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (values.length === 0) {
    return { available: false, averageClvProbability: null, averageClvPercent: null, legs: clvLegs };
  }
  const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    available: true,
    averageClvProbability: roundTo(avg, 4),
    averageClvPercent: roundTo(avg * 100, 2),
    legs: clvLegs,
  };
}

function classifyProcessVsLuck(result: ShadowGrade['parlayResult'], clvAvg: number | null): ShadowProcessVsLuck {
  if (result === 'pending') {
    return {
      label: 'pending',
      summary: 'Outcome pending; process and luck review is deferred until legs settle.',
      heuristic: true,
    };
  }
  if (result === 'no_play') {
    return {
      label: 'no_play',
      summary: 'No wager locked; no process-vs-luck result for this slate.',
      heuristic: true,
    };
  }
  if (result === 'win') {
    if (clvAvg !== null && clvAvg > 0) {
      return {
        label: 'process_good_result_good',
        summary: 'Win with positive closing-line value: process and result agree.',
        heuristic: true,
      };
    }
    if (clvAvg !== null && clvAvg < 0) {
      return {
        label: 'result_luck_possible',
        summary: 'Win with negative closing-line value: result may be luck; keep this as an observation.',
        heuristic: true,
      };
    }
    if (clvAvg === 0) {
      return {
        label: 'win_no_clv_edge',
        summary: 'Win with no CLV edge: result alone does not validate the process.',
        heuristic: true,
      };
    }
    return {
      label: 'win_clv_unavailable',
      summary: 'Win without CLV data: cannot separate process from luck.',
      heuristic: true,
    };
  }
  if (result === 'loss') {
    if (clvAvg !== null && clvAvg > 0) {
      return {
        label: 'process_good_result_unlucky',
        summary: 'Loss with positive closing-line value: process looked sound; one game is variance.',
        heuristic: true,
      };
    }
    if (clvAvg !== null && clvAvg < 0) {
      return {
        label: 'process_bad_result_bad',
        summary: 'Loss with negative closing-line value: process and result both weak.',
        heuristic: true,
      };
    }
    if (clvAvg === 0) {
      return {
        label: 'loss_no_clv_edge',
        summary: 'Loss with no CLV edge: review the entry process.',
        heuristic: true,
      };
    }
    return {
      label: 'loss_clv_unavailable',
      summary: 'Loss without CLV data: review the process.',
      heuristic: true,
    };
  }
  return clvAvg !== null && clvAvg > 0
    ? {
        label: 'push_positive_clv',
        summary: 'Push with positive closing-line value: process looked sound; treat result as neutral.',
        heuristic: true,
      }
    : {
        label: 'push',
        summary: 'Push: result is neutral; keep tracking over more games.',
        heuristic: true,
      };
}

function readExplicitWinProbability(pick: ShadowLockedPick): {
  winProbability: number | null;
  winProbabilitySource: string | null;
  invalidRaw: string | null;
} {
  const rawPick = pick as any;
  const candidates: Array<[unknown, string | null]> = [
    [
      rawPick.winProbability,
      typeof rawPick.winProbabilitySource === 'string' && rawPick.winProbabilitySource.trim()
        ? rawPick.winProbabilitySource.trim()
        : 'pick.winProbability',
    ],
    [
      rawPick.win_probability,
      typeof rawPick.win_probability_source === 'string' && rawPick.win_probability_source.trim()
        ? rawPick.win_probability_source.trim()
        : 'pick.win_probability',
    ],
    [rawPick.parlayWinProbability, 'pick.parlayWinProbability'],
    [rawPick.parlay_win_probability, 'pick.parlay_win_probability'],
    [rawPick.probability, 'pick.probability'],
  ];
  for (const [raw, source] of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    const normalized = normalizeWinProbability(raw);
    if (normalized !== null) {
      return { winProbability: normalized, winProbabilitySource: source, invalidRaw: null };
    }
    return { winProbability: null, winProbabilitySource: source, invalidRaw: String(raw) };
  }
  return { winProbability: null, winProbabilitySource: null, invalidRaw: null };
}

function buildConfidenceBrier(pick: ShadowLockedPick, result: ShadowGrade['parlayResult']): ShadowConfidenceBrier {
  const confidence = pick.confidence;
  const explicit = readExplicitWinProbability(pick);
  const { winProbability, winProbabilitySource } = explicit;

  if (result === 'no_play') {
    return {
      confidence: 0,
      winProbability: null,
      winProbabilitySource: null,
      outcomeScore: null,
      brier: null,
      available: false,
      reason: 'No wager locked; Brier score not applicable.',
      note: 'No wager locked; Brier score not applicable.',
    };
  }

  if (result === 'pending') {
    const reason =
      winProbability !== null
        ? 'Outcome pending; Brier score deferred.'
        : explicit.invalidRaw !== null
          ? `Outcome pending; Brier score deferred. Explicit win probability ${explicit.invalidRaw} is invalid; expected a calibrated probability between 0 and 1.`
          : 'Outcome pending; Brier score deferred. No explicit calibrated win probability on the pick; confidence is not a win probability.';
    return {
      confidence,
      winProbability,
      winProbabilitySource,
      outcomeScore: null,
      brier: null,
      available: false,
      reason,
      note:
        winProbability !== null
          ? `Outcome pending; Brier score deferred. Win probability ${winProbability}${winProbabilitySource ? ` (${winProbabilitySource})` : ''}.`
          : `${reason} Confidence ${confidence}.`,
    };
  }

  const outcomeScore = result === 'win' ? 1 : result === 'loss' ? 0 : 0.5;
  if (winProbability === null) {
    const reason =
      explicit.invalidRaw !== null
        ? `Explicit win probability ${explicit.invalidRaw} is invalid; expected a calibrated probability between 0 and 1.`
        : 'No explicit calibrated win probability on the pick; confidence is not a win probability.';
    return {
      confidence,
      winProbability: null,
      winProbabilitySource,
      outcomeScore,
      brier: null,
      available: false,
      reason,
      note: `Brier unavailable: ${reason} Confidence ${confidence}; outcome score ${outcomeScore}.`,
    };
  }

  const brier = roundTo((winProbability - outcomeScore) ** 2, 4);
  const calibration = brier <= 0.1 ? 'well calibrated for this game' : brier <= 0.25 ? 'moderately calibrated' : 'poorly calibrated';
  return {
    confidence,
    winProbability,
    winProbabilitySource,
    outcomeScore,
    brier,
    available: true,
    reason: null,
    note: `Win probability ${winProbability}${winProbabilitySource ? ` (${winProbabilitySource})` : ''}; outcome score ${outcomeScore}; Brier ${brier} (${calibration}). Confidence ${confidence} is not used as win probability. One game is a calibration observation, not proof.`,
  };
}

function buildNextChanges(pick: ShadowLockedPick, grade: ShadowGrade, process: ShadowProcessVsLuck): string[] {
  const changes = [...pick.managerReported.nextChanges];
  if (grade.parlayResult === 'pending') {
    changes.push('Re-run grade and audit after pending events finish.');
  } else if (grade.parlayResult === 'no_play') {
    changes.push('Review why no valid 3-leg parlay qualified.');
  } else if (grade.parlayResult === 'win') {
    if (process.label === 'result_luck_possible') {
      changes.push('Do not promote this win to a rule; flag negative-CLV legs.');
    } else if (process.label === 'process_good_result_good') {
      changes.push('Keep the process; collect more games before changing validated rules.');
    } else {
      changes.push('Add closing-odds capture so CLV can separate process from luck.');
    }
  } else if (grade.parlayResult === 'loss') {
    if (process.label === 'process_good_result_unlucky') {
      changes.push('Keep process; review variance over more games.');
    } else {
      changes.push('Tighten the entry filter for the losing leg pattern.');
    }
  } else {
    changes.push('Treat the push as neutral and keep tracking.');
  }
  return Array.from(new Set(changes.filter(Boolean)));
}

function buildObservationText(pick: ShadowLockedPick, grade: ShadowGrade, process: ShadowProcessVsLuck, clv: ShadowAuditClv): string {
  if (pick.status === 'no_play' || grade.parlayResult === 'no_play') {
    return `NO_PLAY: ${pick.noPlayReason || pick.reasoning}`;
  }
  const legs = grade.legs.map((leg) => `${leg.rowId} ${leg.result}`).join(', ');
  const clvText = clv.available ? `avg CLV ${clv.averageClvPercent}%` : 'CLV unavailable';
  const cited = pick.lessonCitations.length > 0 ? `cited ${pick.lessonCitations.map((c) => c.id).join(', ')}` : 'no cited lessons';
  return `${grade.parlayResult.toUpperCase()}: ${legs}; ${clvText}; process: ${process.label}; ${cited}.`;
}

function truncate(text: string, max: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function isRuleLessonEntry(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.kind === 'rule') return true;
  return entry.kind == null && /^RULE-/i.test(String(entry.id || ''));
}

function buildAuditMarkdownBlock(params: {
  date: string;
  pick: ShadowLockedPick;
  grade: ShadowGrade;
  process: ShadowProcessVsLuck;
  clv: ShadowAuditClv;
  confidenceBrier: ShadowConfidenceBrier;
  dataIgnored: string[];
  missingData: string[];
  nextChanges: string[];
  citedRuleIds: string[];
  comparison?: ShadowAuditComparisonSummary | null;
}): string {
  const { date, pick, grade, process, clv, confidenceBrier, dataIgnored, missingData, nextChanges, citedRuleIds, comparison } = params;
  const legResults =
    grade.legs.length > 0
      ? grade.legs.map((leg) => `${leg.rowId} ${leg.optionText}: ${leg.result} (${leg.reason})`).join('; ')
      : pick.status === 'no_play'
        ? `no play — ${pick.noPlayReason || 'no valid 3-leg parlay'}`
        : 'no legs';
  const clvText = clv.available
    ? `avg ${clv.averageClvPercent}% (${clv.averageClvProbability}); ${clv.legs
        .map((leg) => `${leg.rowId} ${leg.pickOddsAmerican ?? '?'} -> ${leg.closingOddsAmerican ?? '?'}${leg.clvPercent !== null ? ` (${leg.clvPercent}%)` : ''}`)
        .join('; ')}`
    : 'not available';
  const drivers = pick.legs.map((leg) => `${leg.rowId} ${leg.optionText}${leg.matchup ? ` (${leg.matchup})` : ''}`).join('; ');
  const cited = pick.lessonCitations.length > 0 ? pick.lessonCitations.map((c) => `${c.id}: ${truncate(c.text, 100)}`).join('; ') : 'none';
  const rulesUpdated = citedRuleIds.length > 0 ? citedRuleIds.join(', ') : 'none';
  return [
    `### ${date} — Shadow Daily Audit`,
    `- Pick: ${pick.pickId} (${pick.status}${pick.noPlayReason ? `: ${truncate(pick.noPlayReason, 180)}` : ''})`,
    `- Result: ${grade.parlayResult}; legs: ${legResults}`,
    `- Process vs luck: ${process.label} — ${process.summary}`,
    `- CLV: ${clvText}`,
    `- Data that drove pick: ${truncate(pick.reasoning, 400)}${drivers ? ` | legs: ${truncate(drivers, 240)}` : ''} | lessons: ${truncate(cited, 200)}`,
    `- Data ignored: ${dataIgnored.length > 0 ? truncate(dataIgnored.join('; '), 300) : 'not reported'}`,
    `- Missing data: ${missingData.length > 0 ? truncate(missingData.join('; '), 300) : 'none reported'}`,
    `- Confidence/Brier: ${confidenceBrier.note}`,
    `- Next changes: ${nextChanges.length > 0 ? truncate(nextChanges.join('; '), 300) : 'none'}`,
    `- Rules applied/cited: ${rulesUpdated}`,
    `- Comparison (observation only; no rule changes): ${
      comparison ? truncate(comparison.summary, 320) : 'not run'
    }`,
  ].join('\n');
}

export async function auditDailyPick(params: {
  pickPath: string;
  gradePath?: string;
  lessonsPath: string;
  outPath?: string;
  now?: Date;
}): Promise<{ audit: ShadowAudit; auditPath: string; lessonsPath: string }> {
  const pickPath = path.resolve(params.pickPath);
  const pickRaw = await readFile(pickPath, 'utf8');
  let pick: ShadowLockedPick;
  try {
    pick = JSON.parse(pickRaw);
  } catch {
    throw new Error(`Locked pick at ${pickPath} is not valid JSON`);
  }
  if (!pick || typeof pick !== 'object' || pick.tool !== 'shadow-swarm-daily-pick') {
    throw new Error(`File at ${pickPath} is not a shadow-swarm daily pick record`);
  }
  const rawLessonCitations = (pick as any).lessonCitations;
  const rawLessonsApplied = (pick as any).lessonsApplied;
  const lessonCitations: ShadowLessonCitation[] = Array.isArray(rawLessonCitations) ? rawLessonCitations : [];
  const lessonsApplied: ShadowLessonApplied[] = Array.isArray(rawLessonsApplied) ? rawLessonsApplied : [];
  pick.lessonCitations = lessonCitations;
  pick.lessonsApplied = lessonsApplied;
  const gradePath = params.gradePath ? path.resolve(params.gradePath) : gradePathFor(pickPath);
  let grade: ShadowGrade;
  try {
    grade = JSON.parse(await readFile(gradePath, 'utf8'));
  } catch (err: any) {
    throw new Error(`Could not read grade file at ${gradePath}: ${err?.message || err}`);
  }
  if (!grade || typeof grade !== 'object' || grade.tool !== 'shadow-swarm-grade') {
    throw new Error(`File at ${gradePath} is not a shadow-swarm grade record`);
  }
  if (grade.pickId !== pick.pickId) {
    throw new Error(`Grade pickId ${grade.pickId} does not match locked pick ${pick.pickId}`);
  }

  const lessonsPath = path.resolve(params.lessonsPath);
  const lessonsDoc = await loadLessonsDocument(lessonsPath);
  const auditAt = (params.now || new Date()).toISOString();
  const clv = buildClv(grade.legs);
  let processVsLuck = classifyProcessVsLuck(grade.parlayResult, clv.averageClvProbability);
  if (pick.status === 'no_play') processVsLuck = classifyProcessVsLuck('no_play', null);
  const confidenceBrier = buildConfidenceBrier(pick, pick.status === 'no_play' ? 'no_play' : grade.parlayResult);

  const dataIgnored = [...pick.managerReported.dataIgnored];
  const missingData = [...pick.managerReported.missingData];
  if (grade.parlayResult === 'pending' && grade.pendingEventIds.length > 0) {
    missingData.push(`pending outcomes for event(s): ${grade.pendingEventIds.join(', ')}`);
  }
  const nextChanges = buildNextChanges(pick, grade, processVsLuck);

  // L63: explicit manager citations gate the ledger. Only fall back to the
  // legacy lessonsApplied rule list when a pick has no citation data at all.
  const appliedRuleSource = lessonCitations.length > 0 ? lessonCitations : lessonsApplied;
  const appliedRuleIds = Array.from(
    new Set(
      appliedRuleSource
        .filter(isRuleLessonEntry)
        .map((entry: any) => String(entry.id || '').trim())
        .filter(Boolean)
    )
  );
  const citedRuleResults: Record<string, 'win' | 'loss' | 'push' | 'pending' | 'no_play'> = {};
  for (const id of appliedRuleIds) {
    const result = pick.status === 'no_play' ? 'no_play' : grade.parlayResult;
    citedRuleResults[id] = result === 'pending' ? 'pending' : result;
  }

  const comparison = await readComparisonSummaryForAudit(pickPath);
  const observationId = `OBS-AUDIT-${pick.date}`;
  const observationBase = buildObservationText(pick, grade, processVsLuck, clv);
  const observationText = comparison
    ? `${observationBase} ${comparison.summary}`
    : observationBase;
  const auditBlockContent = buildAuditMarkdownBlock({
    date: pick.date,
    pick,
    grade,
    process: processVsLuck,
    clv,
    confidenceBrier,
    dataIgnored,
    missingData,
    nextChanges,
    citedRuleIds: appliedRuleIds,
    comparison,
  });

  const { rawText, ruleUpdates } = updateLessonsForAudit(lessonsDoc, {
    date: pick.date,
    observationId,
    observationText,
    auditBlockContent,
    citedRuleResults,
  });
  await writeLessonsTextSafely(lessonsPath, rawText);
  const afterDoc = parseLessonsMarkdown(rawText, lessonsPath);
  const citedRuleSet = new Set(appliedRuleIds);
  const relevantRuleUpdates = ruleUpdates.filter((update) => citedRuleSet.has(update.ruleId));
  const matchedRuleIds = new Set(relevantRuleUpdates.map((update) => update.ruleId));
  const unmatchedCitations = appliedRuleIds.filter((id) => !matchedRuleIds.has(id));

  const auditPath = params.outPath ? path.resolve(params.outPath) : auditPathFor(pickPath);
  const audit: ShadowAudit = {
    tool: 'shadow-swarm-audit',
    auditedAt: auditAt,
    date: pick.date,
    pickId: pick.pickId,
    snapshotId: pick.snapshotId,
    runId: pick.runId,
    result: {
      pickStatus: pick.status,
      ...(pick.status === 'no_play' ? { noPlayReason: pick.noPlayReason } : {}),
      parlayResult: pick.status === 'no_play' ? 'no_play' : grade.parlayResult,
      legs: grade.legs.map((leg) => ({
        rowId: leg.rowId,
        optionText: leg.optionText,
        result: leg.result,
        reason: leg.reason,
        oddsAmerican: leg.oddsAmerican,
        clvPercent: leg.clvPercent,
      })),
      stakeUnits: pick.stake.units,
      confidence: pick.confidence,
      gradeAttempts: grade.attempts,
    },
    processVsLuck,
    clv,
    dataThatDrovePick: {
      reasoning: pick.reasoning,
      legs: pick.legs.map((leg) => ({
        rowId: leg.rowId,
        eventId: leg.eventId,
        matchup: leg.matchup,
        optionText: leg.optionText,
        oddsAmerican: leg.oddsAmerican,
      })),
      citedLessons: pick.lessonCitations,
    },
    dataIgnored,
    missingData,
    confidenceBrier,
    nextChanges,
    lessonCitations: pick.lessonCitations,
    lessonsUpdate: {
      path: lessonsPath,
      hashBefore: lessonsDoc.hash,
      versionBefore: lessonsDoc.version,
      hashAfter: afterDoc.hash,
      versionAfter: afterDoc.version,
      observationId,
      appliedRuleIds,
      ruleUpdates: relevantRuleUpdates,
      unmatchedCitations,
    },
    comparison,
    lockedPickFile: pickPath,
    lockedPickHash: `sha256:${sha256(pickRaw)}`,
    lockedPickUnmodified: true,
    gradeFile: gradePath,
    auditFile: auditPath,
  };

  await mkdir(path.dirname(auditPath), { recursive: true });
  await writeFile(auditPath, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
  return { audit, auditPath, lessonsPath };
}

export type { ShadowLessonApplied };
