import type { FixtureKind } from './fixtures.ts';

export interface SseFrame {
  event: string;
  data: any;
}

export function parseSse(raw: string): SseFrame[] {
  const frames: SseFrame[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    let data: any = dataLines.join('\n');
    try {
      data = JSON.parse(data);
    } catch {
      // Keep raw text for non-JSON frames.
    }
    frames.push({ event, data });
  }
  return frames;
}

export interface SeatTimingSummary {
  seat: string;
  role: string;
  provider: string;
  model: string;
  durationMs: number;
  inputTokens: number;
  status: string;
}

export interface FailoverSummary {
  seat?: string;
  from?: string;
  to?: string;
  status?: unknown;
  error?: string;
  durationMs?: number;
}

export interface SeatModelSummary {
  seat: string;
  role?: string;
  provider?: string;
  model?: string;
  status?: string;
  durationMs?: number;
  substitutions?: number;
  timeouts?: number;
  configured?: string;
}

export interface SeatVisibilitySummary {
  seat: string;
  role?: string;
  provider?: string;
  model?: string;
  inputChars: number;
  inputTokens: number;
  rIdCount: number;
  slateChars: number;
  dossierChars: number;
  dossierSectionsIncluded: number;
  dossierFullSectionsIncluded: number;
  dossierTruncated: boolean;
  fullSlateParts: number | null;
  fullSlateGames: number | null;
  coveredEventCount: number;
  gapEventCount: number;
}

export interface CitedRowSummary {
  row: string;
  line: string;
}

export interface CriticScorecardSummary {
  seat: string;
  role?: string;
  status: string;
  unstructured: boolean;
  picks: string[];
  parlayRows: string[];
  winProbabilityCount?: number;
}

export interface LiveRunConsensusSummary {
  perRowRowCount: number;
  perRowWithSideCount: number;
  perRowWithHomeAwayCount: number;
  calibratedSeatProbabilityCount: number;
  calibratedSide: string | null;
  calibratedHomeAwayPresent: boolean;
  managerPromptPresent: boolean;
  managerPromptConsensusHeader: boolean;
  managerPromptBrierCalibrated: boolean;
  managerPromptPooledProbabilityLines: number;
  managerPromptSideLines: number;
  managerPromptHomeAwayLines: number;
  managerPromptCredibleBandLines: number;
}

export interface CriticSummary {
  present: boolean;
  status: string;
  picks: string[];
  rowRisksPresent: boolean;
  rowRisks: Array<{ row: string; key_risk: string }>;
}

export interface CompactionEventSummary {
  provider?: string;
  model?: string;
  fromChars?: number;
  toChars?: number;
  fromSystemChars?: number;
  toSystemChars?: number;
  systemSwapped: boolean;
  estimatedTokens?: number;
  fits: boolean;
}

export interface LessonBlockSummary {
  chars: number;
  rowIds: string[];
  priorSlateRows: number;
  text: string;
}

export interface LiveRunSignals {
  actions: Record<string, number>;
  criticCompactions: CompactionEventSummary[];
  criticFailoverSuccessCount: number;
  criticProviderFailoverSuccessCount: number;
  criticReuseCount: number;
  managerRecoveryCount: number;
  managerFailoverCount: number;
  managerNullRepairCount: number;
  blanketVetoCount: number;
  criticUnavailable: boolean;
  criticScorecardInvalidCount: number;
  criticScorecardUnstructuredCount: number;
  analystFailedCount: number;
  scorecardInvalidCount: number;
  scorecardUnstructuredCount: number;
  promptExceedsSkipCount: number;
  a2PromptExceedsSkipCount: number;
  skippedTpmWaitCount: number;
  criticFailoverTriggerCount: number;
  criticFailureDetected: boolean;
  hasRunTimeout: boolean;
  hasRunDeadlineExceeded: boolean;
  hasAllAnalystsFailed: boolean;
  clusterAggregationPresent: boolean;
  priorSlateRowLines: number;
  priorSlateRowLinesWithRowId: number;
  lessonsBlocks: LessonBlockSummary[];
}

export interface LiveRunSummary {
  fixture: FixtureKind;
  httpStatus: number;
  workflowId: string | null;
  buildId: string | null;
  bodyBytesHeader: string | null;
  manualOddsNote: string | null;
  elapsedMs: number;
  frameCounts: Record<string, number>;
  completePresent: boolean;
  status: string;
  partial: boolean;
  degraded: string[];
  transportError?: string;
  diagnostics: {
    totalMs: number | null;
    hop1ToolsMs: number | null;
    seatTimings: SeatTimingSummary[];
    failovers: FailoverSummary[];
  };
  seatModels: Record<string, SeatModelSummary>;
  modelSubstitutions: unknown[];
  seatVisibility: SeatVisibilitySummary[];
  finalAnalysis: {
    uiTitle: string | null;
    summary: string | null;
    picks: Array<{ row: string; side: string; market: string; eventId: string }>;
    wageringPass: boolean | null;
    criticApproved: boolean | null;
    managerSynthesisRecovered: boolean;
    verdict: any;
    passResult: any;
    reason: string | null;
  };
  blackboard: {
    critic: CriticSummary;
    citedRows: CitedRowSummary[];
    scorecards: CriticScorecardSummary[];
  };
  consensus: LiveRunConsensusSummary;
  signals: LiveRunSignals;
}

export interface RunSummaryInput {
  fixture: FixtureKind;
  raw: string;
  frames: SseFrame[];
  httpStatus: number;
  elapsedMs: number;
  headers?: {
    workflowId?: string | null;
    buildId?: string | null;
    bodyBytes?: string | null;
    manualOddsNote?: string | null;
  };
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function uniqueStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

export function extractSummary(input: RunSummaryInput): LiveRunSummary {
  const { fixture, raw, frames, httpStatus, elapsedMs } = input;
  const framesByEvent: Record<string, number> = {};
  for (const frame of frames) framesByEvent[frame.event] = (framesByEvent[frame.event] || 0) + 1;

  const completeFrame = frames.find((frame) => frame.event === 'swarm_complete');
  const complete: any = completeFrame?.data ?? {};
  const diagnostics: any = complete.diagnostics ?? {};
  const final: any = complete.finalAnalysis ?? {};
  const blackboard: any = complete.blackboard ?? {};

  const actions: Record<string, number> = {};
  const criticCompactions: CompactionEventSummary[] = [];
  let criticFailoverSuccessCount = 0;
  let criticProviderFailoverSuccessCount = 0;
  let criticReuseCount = 0;
  let managerRecoveryCount = 0;
  let managerFailoverCount = 0;
  let managerNullRepairCount = 0;
  let blanketVetoCount = 0;
  let criticScorecardInvalidCount = 0;
  let criticScorecardUnstructuredCount = 0;
  let analystFailedCount = 0;
  let scorecardInvalidCount = 0;
  let scorecardUnstructuredCount = 0;
  let promptExceedsSkipCount = 0;
  let a2PromptExceedsSkipCount = 0;
  let skippedTpmWaitCount = 0;
  let criticFailoverTriggerCount = 0;

  for (const frame of frames) {
    const data = frame.data;
    if (!data || typeof data !== 'object') continue;
    const action = typeof data.action === 'string' ? data.action : '';
    if (!action) continue;
    actions[action] = (actions[action] || 0) + 1;
    const role = String(data.agentRole || data.seat || '');
    const isCriticRole = /critic|risk/i.test(role);
    const isManagerRole = /manager/i.test(role);

    if (action === 'Critic Prompt Compacted for Provider Budget') {
      const out = data.output ?? {};
      criticCompactions.push({
        provider: out.provider,
        model: out.model,
        fromChars: out.fromChars,
        toChars: out.toChars,
        fromSystemChars: out.fromSystemChars,
        toSystemChars: out.toSystemChars,
        systemSwapped: out.systemSwapped === true,
        estimatedTokens: out.estimatedTokens,
        fits: out.fits === true,
      });
    }
    if (action === 'Critic Scorecard Failover Succeeded') criticFailoverSuccessCount += 1;
    if (action === 'Critic Scorecard Reused from Early Pass') criticReuseCount += 1;
    if (/^Manager (?:Synthesis|Verification) Recovered from Specialist Picks/.test(action)) {
      managerRecoveryCount += 1;
    }
    if (action.startsWith('Completed execution via failover') && isManagerRole) {
      managerFailoverCount += 1;
    }
    if (isManagerRole && data.output && typeof data.output === 'object') {
      const output = data.output as any;
      const noPicks =
        output.picks == null || (Array.isArray(output.picks) && output.picks.length === 0);
      if (output._repaired === true && noPicks) managerNullRepairCount += 1;
    }
    if (action.startsWith('Completed execution via failover') && isCriticRole) {
      criticProviderFailoverSuccessCount += 1;
    }
    if (action.startsWith('Blanket Critic Veto')) blanketVetoCount += 1;
    if (action === 'Analyst Failed (seat degraded)') analystFailedCount += 1;
    if (action.startsWith('Scorecard Invalid')) {
      scorecardInvalidCount += 1;
      if (isCriticRole) criticScorecardInvalidCount += 1;
    }
    if (action.startsWith('Scorecard Unstructured')) {
      scorecardUnstructuredCount += 1;
      if (isCriticRole) criticScorecardUnstructuredCount += 1;
    }
    if (action === 'Provider Skipped') {
      const out = data.output ?? {};
      const reason = String(out.reason || data.failover?.reason || data.prompt || data.error || '');
      if (reason.includes('prompt_exceeds_provider_limit')) {
        promptExceedsSkipCount += 1;
        if (/market/i.test(role) || data.seat === 'a2') a2PromptExceedsSkipCount += 1;
      }
      if (reason.includes('skipped_tpm_wait')) skippedTpmWaitCount += 1;
    }
    if (
      (action === 'Provider Failover Triggered' || action === 'Provider Skipped') &&
      isCriticRole
    ) {
      criticFailoverTriggerCount += 1;
    }
  }

  const degraded: string[] = Array.isArray(complete.degraded) ? complete.degraded.map(String) : [];
  const criticUnavailable = /Critic Unavailable/i.test(raw);
  const hasRunTimeout = /\brun_timeout\b/.test(raw);
  const hasRunDeadlineExceeded = /\brun_deadline_exceeded\b/.test(raw);
  // Only this run's error frames count. Stale agentPerformanceStats telemetry (Workflow Metrics
  // Baseline events, swarm_complete.metrics) can repeat an older run's lastError string.
  const hasAllAnalystsFailed = frames.some((frame) => {
    const data: any = frame.data;
    if (frame.event === 'swarm_error') {
      return /All analysts failed/.test(String(data?.error ?? data ?? ''));
    }
    if (frame.event === 'swarm_event' && String(data?.action ?? '') === 'Error') {
      return /All analysts failed/.test(String(data?.error ?? data?.prompt ?? ''));
    }
    return false;
  });
  const criticFailureDetected =
    criticFailoverTriggerCount > 0 ||
    criticScorecardInvalidCount > 0 ||
    criticScorecardUnstructuredCount > 0 ||
    degraded.includes('critic') ||
    criticUnavailable;

  const seatTimings: SeatTimingSummary[] = Array.isArray(diagnostics.seatTimings)
    ? diagnostics.seatTimings.map((item: any) => ({
        seat: String(item?.seat ?? ''),
        role: String(item?.role ?? ''),
        provider: String(item?.provider ?? ''),
        model: String(item?.model ?? ''),
        durationMs: asNumber(item?.durationMs),
        inputTokens: asNumber(item?.inputTokens),
        status: String(item?.status ?? ''),
      }))
    : [];

  const failovers: FailoverSummary[] = Array.isArray(diagnostics.failovers)
    ? diagnostics.failovers.map((item: any) => ({
        seat: item?.seat ? String(item.seat) : undefined,
        from: item?.from ? String(item.from) : undefined,
        to: item?.to ? String(item.to) : undefined,
        status: item?.status,
        error: item?.error ? String(item.error) : undefined,
        durationMs: typeof item?.durationMs === 'number' ? item.durationMs : undefined,
      }))
    : [];

  const seatModels: Record<string, SeatModelSummary> = {};
  if (complete.seat_models && typeof complete.seat_models === 'object') {
    for (const [seat, value] of Object.entries<any>(complete.seat_models)) {
      seatModels[seat] = {
        seat: String(value?.seat ?? seat),
        role: value?.role ? String(value.role) : undefined,
        provider: value?.provider ? String(value.provider) : undefined,
        model: value?.model ? String(value.model) : undefined,
        status: value?.status ? String(value.status) : undefined,
        durationMs: typeof value?.durationMs === 'number' ? value.durationMs : undefined,
        substitutions: typeof value?.substitutions === 'number' ? value.substitutions : undefined,
        timeouts: typeof value?.timeouts === 'number' ? value.timeouts : undefined,
        configured: value?.configured ? String(value.configured) : undefined,
      };
    }
  }

  const seatVisibility: SeatVisibilitySummary[] = Array.isArray(complete.seat_visibility)
    ? complete.seat_visibility.map((item: any) => ({
        seat: String(item?.seat ?? ''),
        role: item?.role ? String(item.role) : undefined,
        provider: item?.provider ? String(item.provider) : undefined,
        model: item?.model ? String(item.model) : undefined,
        inputChars: asNumber(item?.inputChars),
        inputTokens: asNumber(item?.inputTokens),
        rIdCount: asNumber(item?.rIdCount),
        slateChars: asNumber(item?.slateChars),
        dossierChars: asNumber(item?.dossierChars),
        dossierSectionsIncluded: asNumber(item?.dossierSectionsIncluded),
        dossierFullSectionsIncluded: asNumber(item?.dossierFullSectionsIncluded),
        dossierTruncated: item?.dossierTruncated === true,
        fullSlateParts: typeof item?.fullSlateParts === 'number' ? item.fullSlateParts : null,
        fullSlateGames: typeof item?.fullSlateGames === 'number' ? item.fullSlateGames : null,
        coveredEventCount: Array.isArray(item?.coveredEventIds) ? item.coveredEventIds.length : 0,
        gapEventCount: Array.isArray(item?.gapEventIds) ? item.gapEventIds.length : 0,
      }))
    : [];

  const rawCitedRows: any[] = Array.isArray(blackboard.citedRows) ? blackboard.citedRows : [];
  const citedRows: CitedRowSummary[] = rawCitedRows.map((entry) => {
    if (typeof entry === 'string') {
      const match = entry.match(/\bR\d+\b/);
      return { row: match?.[0] ?? '', line: entry };
    }
    return {
      row: String(entry?.row ?? '').trim(),
      line: String(entry?.line ?? '').trim(),
    };
  });

  const rawScorecards: any[] = Array.isArray(blackboard.scorecards) ? blackboard.scorecards : [];
  const scorecards: CriticScorecardSummary[] = rawScorecards.map((entry) => ({
    seat: String(entry?.seat ?? ''),
    role: entry?.role ? String(entry.role) : undefined,
    status: String(entry?.status ?? ''),
    unstructured: entry?.unstructured === true,
    picks: Array.isArray(entry?.picks)
      ? entry.picks
          .map((pick: any) => (typeof pick === 'string' ? pick : String(pick?.row ?? '')))
          .filter(Boolean)
      : [],
    parlayRows: Array.isArray(entry?.parlay?.rows)
      ? entry.parlay.rows.map((row: any) => String(row ?? '')).filter(Boolean)
      : [],
    winProbabilityCount: Array.isArray(entry?.picks)
      ? entry.picks.filter((pick: any) => {
          if (!pick || typeof pick !== 'object') return false;
          const prob = pick.win_probability ?? pick.winProbability;
          return typeof prob === 'number' && Number.isFinite(prob);
        }).length
      : 0,
  }));

  const criticRaw: any = blackboard.critic && typeof blackboard.critic === 'object' ? blackboard.critic : null;
  const critic: CriticSummary = {
    present: Boolean(criticRaw),
    status: String(criticRaw?.status ?? ''),
    picks: Array.isArray(criticRaw?.picks)
      ? criticRaw.picks.map((pick: any) => String(pick?.row ?? pick ?? '')).filter(Boolean)
      : [],
    rowRisksPresent: Array.isArray(criticRaw?.row_risks),
    rowRisks: Array.isArray(criticRaw?.row_risks)
      ? criticRaw.row_risks.map((risk: any) => ({
          row: String(risk?.row ?? ''),
          key_risk: String(risk?.key_risk ?? ''),
        }))
      : [],
  };

  // Extract lessons blocks and prior-slate markers from unique prompts in SSE frames.
  const promptSet = new Set<string>();
  for (const frame of frames) {
    const prompt = frame.data?.prompt;
    if (typeof prompt === 'string' && prompt.length > 0) promptSet.add(prompt);
  }
  let priorSlateRowLines = 0;
  let priorSlateRowLinesWithRowId = 0;
  const lessonMap = new Map<string, LessonBlockSummary>();
  for (const prompt of promptSet) {
    const lines = prompt.split(/\r?\n/);
    for (const line of lines) {
      if (/prior-slate row/i.test(line)) {
        priorSlateRowLines += 1;
        if (/\bR\d+\b/.test(line)) priorSlateRowLinesWithRowId += 1;
      }
    }
    let i = 0;
    while (i < lines.length) {
      const start = lines[i]!.match(/^\s*Lessons:\s*(.*)$/);
      if (!start) {
        i += 1;
        continue;
      }
      const blockLines: string[] = [];
      const remainder = start[1]?.trim() ?? '';
      if (remainder) blockLines.push(remainder);
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i]!;
        if (/^\s*(?:OUTPUT FORMAT\b|Injury evidence:|\[Deterministic Pre-Check Flags\]|\[SYSTEM\b)/.test(candidate)) {
          break;
        }
        blockLines.push(candidate);
        i += 1;
      }
      const text = blockLines.join('\n').trim();
      if (!text) continue;
      const rowIds = uniqueStrings(Array.from(text.matchAll(/\bR\d+\b/g)).map((match) => match[0]));
      const priorSlateRows = (text.match(/prior-slate row/gi) || []).length;
      if (!lessonMap.has(text)) {
        lessonMap.set(text, { chars: text.length, rowIds, priorSlateRows, text });
      }
    }
  }

  const finalPicks: Array<{ row: string; side: string; market: string; eventId: string }> = Array.isArray(
    final.picks
  )
    ? final.picks.map((pick: any) => ({
        row: String(pick?.row ?? ''),
        side: String(pick?.side ?? ''),
        market: String(pick?.market ?? ''),
        eventId: String(pick?.eventId ?? pick?.event_id ?? ''),
      }))
    : [];

  const clusterAggregationPresent = frames.some((frame) => frame.data?.stage === 'cluster_aggregation');

  const scorecardManagerPrompts = Array.from(promptSet).filter(
    (prompt) =>
      prompt.includes('Analyst shortlist (rows an analyst cited):') ||
      prompt.includes('Board (cite these row ids, header first):')
  );
  const scorecardManagerPromptLines = scorecardManagerPrompts.flatMap((prompt) =>
    prompt.split(/\r?\n/)
  );
  const managerPromptPresent = scorecardManagerPrompts.length > 0;
  const managerPromptConsensusHeader = scorecardManagerPrompts.some((prompt) =>
    /\[Cross-Analyst Consensus & Arbitration/.test(prompt)
  );
  const managerPromptBrierCalibrated = scorecardManagerPrompts.some((prompt) =>
    /Brier-Calibrated/.test(prompt)
  );
  const managerPromptPooledProbabilityLines = scorecardManagerPromptLines.filter((line) =>
    /Pooled Probability=/.test(line)
  ).length;
  const managerPromptSideLines = scorecardManagerPromptLines.filter(
    (line) => /Pooled Probability=/.test(line) && /\((?:HOME|AWAY|OVER|UNDER)\)/.test(line)
  ).length;
  const managerPromptHomeAwayLines = scorecardManagerPromptLines.filter(
    (line) => /Home=\d+(?:\.\d+)?%/.test(line) && /Away=\d+(?:\.\d+)?%/.test(line)
  ).length;
  const managerPromptCredibleBandLines = scorecardManagerPromptLines.filter((line) =>
    /Credible Band:/.test(line)
  ).length;

  const consensusRaw: any = complete.consensus && typeof complete.consensus === 'object' ? complete.consensus : {};
  const perRowRaw = consensusRaw.perRowEnsemble?.rows;
  const perRowRows: any[] =
    perRowRaw && typeof perRowRaw === 'object' ? Object.values(perRowRaw) : [];
  const perRowWithSideCount = perRowRows.filter((row: any) => {
    const side = row?.canonicalSide ?? row?.side;
    return typeof side === 'string' && side.trim().length > 0;
  }).length;
  const perRowWithHomeAwayCount = perRowRows.filter(
    (row: any) =>
      typeof row?.homeProbability === 'number' && Number.isFinite(row.homeProbability) &&
      typeof row?.awayProbability === 'number' && Number.isFinite(row.awayProbability)
  ).length;
  const calibratedRaw: any =
    consensusRaw.calibratedEnsemble && typeof consensusRaw.calibratedEnsemble === 'object'
      ? consensusRaw.calibratedEnsemble
      : {};
  const calibratedWeights: any[] = Array.isArray(calibratedRaw.seatWeights) ? calibratedRaw.seatWeights : [];
  const calibratedSeatProbabilityCount = calibratedWeights.filter((seat: any) => {
    const prob = seat?.rawProbability ?? seat?.pickedProbability;
    return typeof prob === 'number' && Number.isFinite(prob) && prob > 0 && prob < 1;
  }).length;
  const calibratedSideRaw = calibratedRaw.side ?? calibratedRaw.canonicalSide;
  const consensus: LiveRunConsensusSummary = {
    perRowRowCount: perRowRows.length,
    perRowWithSideCount,
    perRowWithHomeAwayCount,
    calibratedSeatProbabilityCount,
    calibratedSide: typeof calibratedSideRaw === 'string' && calibratedSideRaw.trim() ? calibratedSideRaw : null,
    calibratedHomeAwayPresent:
      typeof calibratedRaw.homeProbability === 'number' && Number.isFinite(calibratedRaw.homeProbability) &&
      typeof calibratedRaw.awayProbability === 'number' && Number.isFinite(calibratedRaw.awayProbability),
    managerPromptPresent,
    managerPromptConsensusHeader,
    managerPromptBrierCalibrated,
    managerPromptPooledProbabilityLines,
    managerPromptSideLines,
    managerPromptHomeAwayLines,
    managerPromptCredibleBandLines,
  };

  return {
    fixture,
    httpStatus,
    workflowId: complete.workflowId
      ? String(complete.workflowId)
      : input.headers?.workflowId ?? null,
    buildId: input.headers?.buildId ?? null,
    bodyBytesHeader: input.headers?.bodyBytes ?? null,
    manualOddsNote: input.headers?.manualOddsNote ?? null,
    elapsedMs,
    frameCounts: framesByEvent,
    completePresent: Boolean(completeFrame),
    status: String(complete.status ?? ''),
    partial: complete.partial === true,
    degraded,
    diagnostics: {
      totalMs: typeof diagnostics.totalMs === 'number' ? diagnostics.totalMs : null,
      hop1ToolsMs: typeof diagnostics.hop1ToolsMs === 'number' ? diagnostics.hop1ToolsMs : null,
      seatTimings,
      failovers,
    },
    seatModels,
    modelSubstitutions: Array.isArray(complete.model_substitutions) ? complete.model_substitutions : [],
    seatVisibility,
    finalAnalysis: {
      uiTitle: final.ui_title ? String(final.ui_title) : null,
      summary: typeof final.summary === 'string' ? final.summary : null,
      picks: finalPicks,
      wageringPass: typeof final.wageringPass === 'boolean' ? final.wageringPass : null,
      criticApproved: typeof final.criticApproved === 'boolean' ? final.criticApproved : null,
      managerSynthesisRecovered: final.managerSynthesisRecovered === true,
      verdict: final.verdict_v1 ?? null,
      passResult: final.passResult ?? null,
      reason: final.reason ? String(final.reason) : null,
    },
    blackboard: {
      critic,
      citedRows,
      scorecards,
    },
    consensus,
    signals: {
      actions,
      criticCompactions,
      criticFailoverSuccessCount,
      criticProviderFailoverSuccessCount,
      criticReuseCount,
      managerRecoveryCount,
      managerFailoverCount,
      managerNullRepairCount,
      blanketVetoCount,
      criticUnavailable,
      criticScorecardInvalidCount,
      criticScorecardUnstructuredCount,
      analystFailedCount,
      scorecardInvalidCount,
      scorecardUnstructuredCount,
      promptExceedsSkipCount,
      a2PromptExceedsSkipCount,
      skippedTpmWaitCount,
      criticFailoverTriggerCount,
      criticFailureDetected,
      hasRunTimeout,
      hasRunDeadlineExceeded,
      hasAllAnalystsFailed,
      clusterAggregationPresent,
      priorSlateRowLines,
      priorSlateRowLinesWithRowId,
      lessonsBlocks: Array.from(lessonMap.values()),
    },
  };
}
