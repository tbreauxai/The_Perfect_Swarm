import { describe, expect, it } from 'vitest';
import { extractSummary, parseSse } from './sse.ts';

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe('live-verify SSE summary extraction', () => {
  it('parses SSE blocks and extracts critic/pass/lesson signals', () => {
    const lessonPrompt = [
      'Task:',
      'Analyze the slate',
      '',
      'Lessons:',
      '[Baseline 1]: R12: Fade prior-slate row R33 when rest edge is stale.',
      'prior-slate row without an id',
      '',
      'OUTPUT FORMAT (scorecard mode):',
      '{"row":"R99"}',
    ].join('\n');
    const raw = [
      sse('swarm_started', { workflowId: 'wf-test' }),
      sse('swarm_event', {
        action: 'Critic Prompt Compacted for Provider Budget',
        agentRole: 'Risk Critic',
        prompt: 'compacted',
        output: {
          provider: 'groq',
          model: 'openai/gpt-oss-120b',
          fromChars: 8000,
          toChars: 3000,
          fromSystemChars: 5000,
          toSystemChars: 1500,
          systemSwapped: true,
          estimatedTokens: 900,
          fits: true,
        },
      }),
      sse('swarm_event', {
        action: 'Provider Skipped',
        agentRole: 'Market Proposer',
        prompt: 'Skipped provider target: prompt_exceeds_provider_limit',
        output: { reason: 'prompt_exceeds_provider_limit' },
      }),
      sse('swarm_event', {
        action: 'Scorecard Unstructured (seat degraded)',
        agentRole: 'Risk Critic',
        prompt: 'bad critic output',
      }),
      sse('swarm_event', {
        action: 'Critic Scorecard Failover Succeeded',
        agentRole: 'Risk Critic',
        modelName: 'groq / openai/gpt-oss-120b',
      }),
      sse('swarm_event', {
        action: 'Completed execution via failover (groq)',
        agentRole: 'Risk Critic',
        prompt: lessonPrompt,
      }),
      sse('swarm_stage', { stage: 'cluster_aggregation' }),
      sse('swarm_complete', {
        workflowId: 'wf-test',
        status: 'complete',
        partial: false,
        degraded: [],
        diagnostics: {
          totalMs: 100000,
          seatTimings: [{ seat: 'a1', durationMs: 20000, status: 'complete' }],
          failovers: [],
        },
        seat_visibility: [
          {
            seat: 'a2',
            inputChars: 2963,
            inputTokens: 1051,
            rIdCount: 7,
            slateChars: 232,
            dossierChars: 1601,
            dossierSectionsIncluded: 1,
            dossierFullSectionsIncluded: 1,
            dossierTruncated: false,
            coveredEventIds: ['nba-1'],
            gapEventIds: [],
          },
        ],
        finalAnalysis: {
          ui_title: 'Parlay',
          picks: [{ row: 'R3', side: 'home', market: 'ML', eventId: 'nba-1' }],
          wageringPass: false,
          criticApproved: true,
          passResult: {
            allSpecialistsPassed: false,
            managerOverrideBlocked: false,
            passReason: 'specialists_proposed',
            specialistSeats: 2,
            specialistPasses: 1,
            specialistProposals: 1,
          },
        },
        blackboard: {
          citedRows: [{ row: 'R3', line: 'R3 | Home ML' }],
          scorecards: [
            {
              seat: 'a1',
              role: 'Quant Proposer',
              status: 'ok',
              picks: [{ row: 'R3' }],
              parlay: { rows: ['R3'] },
            },
            {
              seat: 'a2',
              role: 'Market Proposer',
              status: 'no_play',
              picks: [],
            },
          ],
          critic: {
            status: 'ok',
            picks: [{ row: 'R3' }],
            row_risks: [{ row: 'R3', key_risk: 'late injury' }],
          },
        },
      }),
    ].join('');

    const frames = parseSse(raw);
    expect(frames.map((frame) => frame.event)).toContain('swarm_complete');
    const summary = extractSummary({
      fixture: 'single',
      raw,
      frames,
      httpStatus: 200,
      elapsedMs: 101000,
      headers: { workflowId: 'wf-header', buildId: 'abc', bodyBytes: '1500' },
    });

    expect(summary.completePresent).toBe(true);
    expect(summary.status).toBe('complete');
    expect(summary.workflowId).toBe('wf-test');
    expect(summary.buildId).toBe('abc');
    expect(summary.signals.criticCompactions).toEqual([
      expect.objectContaining({ systemSwapped: true, fits: true, provider: 'groq' }),
    ]);
    expect(summary.signals.a2PromptExceedsSkipCount).toBe(1);
    expect(summary.signals.promptExceedsSkipCount).toBe(1);
    expect(summary.signals.criticScorecardUnstructuredCount).toBe(1);
    expect(summary.signals.criticFailureDetected).toBe(true);
    expect(summary.signals.criticFailoverSuccessCount).toBe(1);
    expect(summary.signals.criticProviderFailoverSuccessCount).toBe(1);
    expect(summary.signals.clusterAggregationPresent).toBe(true);
    expect(summary.signals.priorSlateRowLines).toBe(2);
    expect(summary.signals.priorSlateRowLinesWithRowId).toBe(1);
    expect(summary.signals.lessonsBlocks).toHaveLength(1);
    expect(summary.signals.lessonsBlocks[0]?.rowIds).toEqual(['R12', 'R33']);
    expect(summary.signals.lessonsBlocks[0]?.rowIds).not.toContain('R99');
    expect(summary.seatVisibility[0]).toMatchObject({
      seat: 'a2',
      dossierChars: 1601,
      inputTokens: 1051,
      rIdCount: 7,
    });
    expect(summary.blackboard.scorecards[0]).toMatchObject({
      seat: 'a1',
      unstructured: false,
      picks: ['R3'],
      parlayRows: ['R3'],
    });
    expect(summary.blackboard.scorecards[1]).toMatchObject({
      seat: 'a2',
      unstructured: false,
      picks: [],
    });
    expect(summary.blackboard.critic.rowRisksPresent).toBe(true);
    expect(summary.blackboard.critic.rowRisks).toEqual([{ row: 'R3', key_risk: 'late injury' }]);
  });

  it('extracts manager failover, recovery, null-repair and final recovery signals', () => {
    const raw = [
      sse('swarm_event', {
        action: 'Completed execution via failover (cloudflare)',
        agentRole: 'Manager Node',
      }),
      sse('swarm_event', {
        action: 'Manager Synthesis Recovered from Specialist Picks',
        agentRole: 'Manager Node',
      }),
      sse('swarm_event', {
        action: 'Completed execution',
        agentRole: 'Manager Node',
        output: { _repaired: true, ui_title: null, summary: null, picks: null },
      }),
      sse('swarm_complete', {
        workflowId: 'wf-l44',
        status: 'complete',
        partial: false,
        degraded: [],
        finalAnalysis: {
          summary:
            'Risk Critic approved 2-leg parlay: [R11] home; [R24] away. Recovered from specialist scorecards after manager synthesis failed.',
          picks: [{ row: 'R11', side: 'home', market: 'ML', eventId: 'nba-1' }],
          wageringPass: false,
          criticApproved: true,
          managerSynthesisRecovered: true,
        },
      }),
    ].join('');
    const frames = parseSse(raw);
    const summary = extractSummary({
      fixture: 'main',
      raw,
      frames,
      httpStatus: 200,
      elapsedMs: 10,
    });
    expect(summary.signals.managerFailoverCount).toBe(1);
    expect(summary.signals.managerRecoveryCount).toBe(1);
    expect(summary.signals.managerNullRepairCount).toBe(1);
    expect(summary.finalAnalysis.summary).toContain('Recovered from specialist scorecards');
    expect(summary.finalAnalysis.managerSynthesisRecovered).toBe(true);
  });

  it('does not flag R# ids from scorecard examples outside the Lessons block', () => {
    const raw = sse('swarm_event', {
      action: 'Completed execution',
      agentRole: 'Quant Proposer',
      prompt: [
        'Lessons:',
        'Prior-slate row stayed stable after rest advantage.',
        '',
        'OUTPUT FORMAT (scorecard mode):',
        '{"seat":"a1","picks":[{"row":"R12"}]}',
      ].join('\n'),
    });
    const frames = parseSse(raw);
    const summary = extractSummary({
      fixture: 'single',
      raw,
      frames,
      httpStatus: 200,
      elapsedMs: 10,
    });
    expect(summary.signals.priorSlateRowLines).toBe(1);
    expect(summary.signals.priorSlateRowLinesWithRowId).toBe(0);
    expect(summary.signals.lessonsBlocks).toHaveLength(1);
    expect(summary.signals.lessonsBlocks[0]?.rowIds).toEqual([]);
  });

  it('extracts scorecard manager prompt consensus lines from SSE prompts', () => {
    const managerPrompt = [
      'Task:',
      'Build a 2-leg parlay',
      '',
      'Analyst scorecards (one JSON per seat, rows are table row ids):',
      '{"seat":"a1"}',
      '',
      'Critic scorecard:',
      '(no critic this run)',
      '',
      'Analyst shortlist (rows an analyst cited):',
      'R1 | Home ML',
      '',
      '[Cross-Analyst Consensus & Arbitration (Agreement: 80%, Evidence-Weighted: 85%, Level: strong, Confidence: 0.9)]:',
      '• Brier-Calibrated Log-Odds Ensemble (per event/row):',
      '  - nba-1::R1: Pooled Probability=63.0% (HOME), Home=63.0%, Away=37.0% (95% Credible Band: [48.0%, 78.0%], Seats: 2)',
      '  - nba-1::R2: Pooled Probability=58.0% (AWAY), Home=42.0%, Away=58.0% (95% Credible Band: [40.0%, 74.0%], Seats: 2)',
      '',
      'Board (cite these row ids, header first):',
      'R1 | Home ML',
    ].join('\n');
    const raw = [
      sse('swarm_event', {
        action: 'Completed execution',
        agentRole: 'Manager Node',
        prompt: managerPrompt,
      }),
      sse('swarm_complete', { workflowId: 'wf-prompt', status: 'complete' }),
    ].join('');
    const frames = parseSse(raw);
    const summary = extractSummary({
      fixture: 'single',
      raw,
      frames,
      httpStatus: 200,
      elapsedMs: 10,
    });
    expect(summary.consensus).toMatchObject({
      managerPromptPresent: true,
      managerPromptConsensusHeader: true,
      managerPromptBrierCalibrated: true,
      managerPromptPooledProbabilityLines: 2,
      managerPromptSideLines: 2,
      managerPromptHomeAwayLines: 2,
      managerPromptCredibleBandLines: 2,
    });
  });

  it('flags timeout/deadline/all-failed signals from raw SSE', () => {
    const raw = [
      sse('swarm_event', { action: 'Provider Skipped', prompt: 'run_timeout' }),
      sse('swarm_event', { action: 'Error', prompt: 'run_deadline_exceeded' }),
      sse('swarm_error', { error: 'All analysts failed; no analyst output to compile.' }),
    ].join('');
    const frames = parseSse(raw);
    const summary = extractSummary({
      fixture: 'main',
      raw,
      frames,
      httpStatus: 200,
      elapsedMs: 240001,
    });
    expect(summary.completePresent).toBe(false);
    expect(summary.signals.hasRunTimeout).toBe(true);
    expect(summary.signals.hasRunDeadlineExceeded).toBe(true);
    expect(summary.signals.hasAllAnalystsFailed).toBe(true);
  });

  it('does not flag stale telemetry that mentions All analysts failed', () => {
    const stale =
      'All analysts failed; no analyst output to compile. Failed seats: a2, cf-fallback Reason: client_disconnected';
    const raw = [
      sse('swarm_started', { workflowId: 'wf-stale' }),
      sse('swarm_event', {
        action: 'Workflow Metrics Baseline',
        agentRole: 'System Profiler',
        output: {
          agents: {
            'System Orchestrator': { name: 'System Orchestrator', lastError: stale },
          },
        },
      }),
      sse('swarm_complete', {
        workflowId: 'wf-stale',
        status: 'complete',
        metrics: {
          agents: {
            'System Orchestrator': { name: 'System Orchestrator', lastError: stale },
          },
        },
      }),
    ].join('');
    const frames = parseSse(raw);
    const summary = extractSummary({
      fixture: 'main',
      raw,
      frames,
      httpStatus: 200,
      elapsedMs: 100,
    });
    expect(summary.signals.hasAllAnalystsFailed).toBe(false);
  });

  it('flags a this-run swarm_error when all analysts failed', () => {
    const raw = [
      sse('swarm_started', { workflowId: 'wf-fail' }),
      sse('swarm_error', {
        error: 'All analysts failed; no analyst output to compile. Failed seats: a1, a2',
      }),
    ].join('');
    const frames = parseSse(raw);
    const summary = extractSummary({
      fixture: 'main',
      raw,
      frames,
      httpStatus: 500,
      elapsedMs: 5000,
    });
    expect(summary.signals.hasAllAnalystsFailed).toBe(true);
  });
});
