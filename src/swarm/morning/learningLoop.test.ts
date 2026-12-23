import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryCortex } from '../memory.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { resolveMemoryGrounding } from '../engine/memoryGrounding.ts';
import { formatLearnedVerdictContent } from '../engine/learningPipeline.ts';
import {
  fetchPregameLearningContext,
  fetchOnDemandSupabaseContext,
  hydrateCalibrationFromSupabase,
  type SupabaseConfig
} from './supabase.ts';
import { gradeAndRecordFinalGames, DEFAULT_MORNING_SWARM_SEATS } from './feedback.ts';
import { isPipelineAccuracyRole } from '../feedback.ts';
import { computeModelSnapshot } from './judgePrompt.ts';
import { analystLedger } from '../feedback.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import { fitCalibration, observationsForApp } from '../feedback/probabilityCalibration.ts';
import type { SlateGame } from './types.ts';

describe('Closed-Loop Learning & Calibration Upgrades (Qdrant + Supabase)', () => {
  const cfg: SupabaseConfig = {
    supabaseUrl: 'https://test.supabase.co',
    supabaseServiceKey: 'test-service-key'
  };

  const sampleGame: SlateGame = {
    eventId: 'nba-401999001',
    sport: 'basketball_nba',
    league: 'nba',
    homeTeam: 'Boston Celtics',
    awayTeam: 'New York Knicks',
    commenceTime: '2026-10-24T23:30:00Z',
    gameDate: '2026-10-24',
    weatherSnapshot: { isIndoor: true },
    oddsSnapshot: {
      provider: 'DraftKings',
      spread: -6.5,
      overUnder: 224.5,
      homeMoneyLine: -250,
      awayMoneyLine: 205
    },
    rawEvent: {
      completed: true,
      homeScore: 114,
      awayScore: 102
    }
  };

  beforeEach(() => {
    analystLedger.clear();
    globalSpecialistProfiler.reset();
  });

  it('enriches Qdrant stored verdicts with full structured DuelOdds judgments and arguments instead of bare ui_title', () => {
    const verdict = {
      ui_title: 'Analysis complete',
      likelyWinner: 'Boston Celtics',
      winProbHome: 0.68,
      winProbAway: 0.32,
      fairSpread: -5.5,
      fairTotal: 222.0,
      totalLean: 'under',
      arguments: [
        {
          claim: 'Celtics half-court offensive rating +6.4 over Knicks perimeter defense',
          advocate: 'quant',
          weight: 'high',
          supportingData: 'ORTG 119.2 vs 112.8'
        }
      ],
      invalidationConditions: ['Jayson Tatum late scratch']
    };

    const content = formatLearnedVerdictContent(
      'EVENT: New York Knicks @ Boston Celtics',
      verdict,
      'Verified by Risk Critic'
    );

    expect(content).toContain('LikelyWinner=Boston Celtics');
    expect(content).toContain('WinProbHome=68.0%');
    expect(content).toContain('FairSpread=-5.5');
    expect(content).toContain('ORTG 119.2 vs 112.8');
    expect(content).toContain('Jayson Tatum late scratch');
  });

  it('strips stale R# row ids from learned verdict content and feedback', () => {
    const verdict = {
      ui_title: 'Analysis complete',
      likelyWinner: 'Boston Celtics',
      winProbHome: 0.68,
      winProbAway: 0.32,
      fairSpread: -5.5,
      fairTotal: 222.0,
      totalLean: 'under',
      arguments: [
        {
          claim: 'R53: Celtics half-court offense edges Knicks perimeter defense',
          advocate: 'quant',
          weight: 'high',
          supportingData: 'R75: ORTG 119.2 vs 112.8'
        }
      ],
      invalidationConditions: ['R53: Jayson Tatum late scratch']
    };
    const content = formatLearnedVerdictContent(
      'EVENT: New York Knicks @ Boston Celtics (R53 slate check)',
      verdict,
      'R75: do not chase stale row references across slates'
    );
    expect(content).toContain('LikelyWinner=Boston Celtics');
    expect(content).toContain('Celtics half-court offense');
    expect(content).not.toMatch(/\bR\d+\b/);
  });

  it('retrieves both validated wins and graded loss post-mortems even when bypassCache is true', async () => {
    const cortex = new MemoryCortex({
      collectionName: 'test_contrastive_cortex',
      defaultAppId: 'duelodds',
      isolatedStore: true,
      autoSave: false
    });

    await cortex.store(
      'Task: Knicks @ Celtics\nVerdict: LikelyWinner=Boston Celtics | WinProbHome=70.0% | FairSpread=-6.5',
      {
        workflowId: 'wf-win-1',
        originApp: 'duelodds',
        domain: 'sports-betting',
        entityIds: ['celtics', 'knicks']
      },
      false
    );
    await cortex.gradeMemoryByWorkflowId({
      workflowId: 'wf-win-1',
      originApp: 'duelodds',
      outcome: 'win',
      brierScore: 0.09,
      margin: 12,
      predictedProbability: 0.7
    });

    await cortex.store(
      'Task: Knicks @ Celtics\nVerdict: LikelyWinner=Boston Celtics | WinProbHome=78.0% | FairSpread=-9.5 (overrated home bench)',
      {
        workflowId: 'wf-loss-1',
        originApp: 'duelodds',
        domain: 'sports-betting',
        entityIds: ['celtics', 'knicks']
      },
      false
    );
    await cortex.gradeMemoryByWorkflowId({
      workflowId: 'wf-loss-1',
      originApp: 'duelodds',
      outcome: 'loss',
      brierScore: 0.608,
      margin: -7,
      predictedProbability: 0.78,
      settledSummary: 'Knicks 109 @ Celtics 102 (LOSS)'
    });

    const ctx = new SwarmContext();
    const grounding = await resolveMemoryGrounding({
      memoryCortex: cortex,
      task: 'EVENT: New York Knicks @ Boston Celtics',
      targetAppId: 'duelodds',
      includeShared: true,
      bypassCache: true, // Should skip action plan cache, NOT episodic/contrastive retrieval
      toolRegistry: new ToolRegistry(),
      context: ctx
    });

    expect(grounding.actionPlanBypassedQdrant).toBe(false);
    expect(grounding.historicalContext).toContain('[Contrastive Episodic Memory: Validated Wins vs. Past Pitfalls]');
    expect(grounding.historicalContext).toContain('VALIDATED WINNING PATTERNS:');
    expect(grounding.historicalContext).toContain('GRADED LOSS POST-MORTEMS (AVOID REPEATING THESE BIASES):');
    expect(grounding.historicalContext).toContain('Brier=0.608');
    expect(grounding.historicalContext).toContain('Knicks 109 @ Celtics 102 (LOSS)');
  });

  it('computes live line-movement steam delta and team-specific historical calibration from Supabase', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('line_snapshots?event_id=')) {
        // Supabase returns newest-first: latest row then baseline row.
        return new Response(
          JSON.stringify([
            {
              spread: -6.5,
              total: 224.5,
              ml_home: -250,
              is_baseline: false
            },
            {
              spread: -4.5,
              total: 221.5,
              ml_home: -190,
              is_baseline: true
            }
          ]),
          { status: 200 }
        );
      }
      if (u.includes('game_judgments?status=eq.final')) {
        return new Response(
          JSON.stringify([
            {
              home_team: 'Boston Celtics',
              away_team: 'Miami Heat',
              win_prob_home: 0.65,
              fair_spread: -5.0,
              result: { outcome: 'win', margin: 9, home_win: true },
              brier: 0.122
            },
            {
              home_team: 'New York Knicks',
              away_team: 'Boston Celtics',
              win_prob_home: 0.58,
              fair_spread: -2.5,
              result: { outcome: 'loss', margin: -6, home_win: false },
              brier: 0.336
            }
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const pregame = await fetchPregameLearningContext(cfg, sampleGame, fetchMock as unknown as typeof fetch);

    const lineHistoryUrls = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((u) => u.includes('line_snapshots?'));
    expect(lineHistoryUrls).toHaveLength(1);
    const lineHistoryQuery = new URL(lineHistoryUrls[0]!);
    expect(lineHistoryQuery.searchParams.get('order')).toBe('snapshot_at.desc');
    expect(lineHistoryQuery.searchParams.get('limit')).toBe('2');
    expect(lineHistoryQuery.searchParams.get('select')).toBe('spread,total,ml_home,ml_away,book,is_baseline');

    expect(pregame.lineMovement).not.toBeNull();
    expect(pregame.lineMovement?.snapshotsCount).toBe(2);
    expect(pregame.lineMovement?.openingSpread).toBe(-4.5);
    expect(pregame.lineMovement?.currentSpread).toBe(-6.5);
    expect(pregame.lineMovement?.spreadDelta).toBe(-2);
    expect(pregame.lineMovement?.steamDirection).toBe('home_steam');
    expect(pregame.teamHistory?.sampleCount).toBe(2);
    expect(pregame.teamHistory?.wins).toBe(1);
    expect(pregame.teamHistory?.losses).toBe(1);
    expect(pregame.pickCorrectness?.sampleCount).toBe(2);
    expect(pregame.pickCorrectness?.wins).toBe(1);
    expect(pregame.pickCorrectness?.losses).toBe(1);
    expect(pregame.formattedBlock).toContain('[SUPABASE LIVE MARKET STEAM & TEAM CALIBRATION HISTORY]');
    expect(pregame.formattedBlock).toContain('Team Form History');
    expect(pregame.formattedBlock).toContain('Model Pick Correctness');
    expect(pregame.formattedBlock).toContain('Signal=home_steam');
  });

  it('L75: pick correctness does not pollute team form', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('game_judgments?status=eq.final')) {
        return new Response(
          JSON.stringify([
            {
              home_team: 'Boston Celtics',
              away_team: 'Miami Heat',
              win_prob_home: 0.7,
              fair_spread: -6,
              result: { outcome: 'loss', home_win: true, home_score: 110, away_score: 102, margin: 8 },
              brier: 0.09
            },
            {
              home_team: 'Orlando Magic',
              away_team: 'Boston Celtics',
              win_prob_home: 0.55,
              fair_spread: -3,
              result: { outcome: 'win', home_win: true, home_score: 105, away_score: 100, margin: 5 },
              brier: 0.3
            }
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const pregame = await fetchPregameLearningContext(cfg, sampleGame, fetchMock as unknown as typeof fetch);

    expect(pregame.teamHistory).toMatchObject({
      sampleCount: 2,
      wins: 1,
      losses: 1,
      pushes: 0,
      avgMargin: 1.5
    });
    expect(pregame.pickCorrectness).toMatchObject({
      sampleCount: 2,
      wins: 1,
      losses: 1,
      pushes: 0,
      avgBrier: 0.195,
      meanSpreadErrorHomePerspective: 2
    });
    expect(pregame.teamHistory?.recentNotes[0]).toContain('Boston Celtics WIN');
    expect(pregame.teamHistory?.recentNotes[0]).not.toContain('Pick=');
    expect(pregame.teamHistory?.recentNotes[0]).not.toContain('Brier');
    expect(pregame.pickCorrectness?.recentNotes[0]).toContain('Pick=loss');
    expect(pregame.pickCorrectness?.recentNotes[1]).toContain('Pick=win');
    expect(pregame.formattedBlock).toContain('Team Form History (2 settled games: 1W-1L, AvgMargin=+1.5):');
    expect(pregame.formattedBlock).toContain('Model Pick Correctness (2 graded picks: 1W-1L, AvgBrier=0.195, MeanMarginError=+2 pts):');
  });

  it('L75: team performance does not pollute pick correctness', async () => {
    const teamOnlyFetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('game_judgments?status=eq.final')) {
        return new Response(
          JSON.stringify([
            {
              home_team: 'Boston Celtics',
              away_team: 'Miami Heat',
              win_prob_home: 0.7,
              fair_spread: null,
              result: { home_win: true, home_score: 112, away_score: 104, margin: 8 }
            }
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const teamOnly = await fetchPregameLearningContext(cfg, sampleGame, teamOnlyFetch as unknown as typeof fetch);
    expect(teamOnly.teamHistory).toMatchObject({
      sampleCount: 1,
      wins: 1,
      losses: 0,
      pushes: 0,
      avgMargin: 8
    });
    expect(teamOnly.pickCorrectness).toBeNull();
    expect(teamOnly.formattedBlock).toContain('Team Form History');
    expect(teamOnly.formattedBlock).not.toContain('Model Pick Correctness');

    const pickOnlyFetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('game_judgments?status=eq.final')) {
        return new Response(
          JSON.stringify([
            {
              home_team: 'Boston Celtics',
              away_team: 'Miami Heat',
              win_prob_home: 0.7,
              fair_spread: null,
              result: { outcome: 'win' }
            }
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const pickOnly = await fetchPregameLearningContext(cfg, sampleGame, pickOnlyFetch as unknown as typeof fetch);
    expect(pickOnly.teamHistory).toBeNull();
    expect(pickOnly.pickCorrectness).toMatchObject({
      sampleCount: 1,
      wins: 1,
      losses: 0,
      pushes: 0
    });
    expect(pickOnly.formattedBlock).toContain('Model Pick Correctness');
    expect(pickOnly.formattedBlock).not.toContain('Team Form History');
  });

  it('caps line history to 2 rows and keeps an older baseline plus the newest row', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes('line_snapshots?event_id=') && u.includes('is_baseline=eq.true')) {
        return new Response(
          JSON.stringify([
            { spread: -2.5, total: 214.5, ml_home: -120, is_baseline: true }
          ]),
          { status: 200 }
        );
      }
      if (u.includes('line_snapshots?event_id=')) {
        // Simulate newest-first response; baseline is older than newest 2 rows.
        return new Response(
          JSON.stringify([
            { spread: -6.5, total: 224.5, ml_home: -250, is_baseline: false },
            { spread: -5.0, total: 220.5, ml_home: -180, is_baseline: false },
            { spread: -2.5, total: 214.5, ml_home: -120, is_baseline: true }
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const pregame = await fetchPregameLearningContext(cfg, sampleGame, fetchMock as unknown as typeof fetch);

    const lineHistoryUrls = requestedUrls.filter((u) => u.includes('line_snapshots?'));
    expect(lineHistoryUrls).toHaveLength(2);
    const newestQuery = new URL(lineHistoryUrls[0]!);
    expect(newestQuery.searchParams.get('order')).toBe('snapshot_at.desc');
    expect(newestQuery.searchParams.get('limit')).toBe('2');
    expect(newestQuery.searchParams.get('select')).toBe('spread,total,ml_home,ml_away,book,is_baseline');
    const baselineQuery = new URL(lineHistoryUrls[1]!);
    expect(baselineQuery.searchParams.get('is_baseline')).toBe('eq.true');
    expect(baselineQuery.searchParams.get('limit')).toBe('1');
    expect(baselineQuery.searchParams.get('select')).toBe('spread,total,ml_home,ml_away,book,is_baseline');

    expect(pregame.lineMovement?.snapshotsCount).toBe(2);
    expect(pregame.lineMovement?.openingSpread).toBe(-2.5);
    expect(pregame.lineMovement?.currentSpread).toBe(-6.5);
    expect(pregame.lineMovement?.spreadDelta).toBe(-4);
    expect(pregame.lineMovement?.openingTotal).toBe(214.5);
    expect(pregame.lineMovement?.currentTotal).toBe(224.5);
    expect(pregame.lineMovement?.steamDirection).toBe('home_steam');
  });

  it('hydrates probability calibration from settled Supabase game_judgments rows and attributes settled games to Morning analyst seats, not the compiler', async () => {
    const settledRows = Array.from({ length: 10 }, (_, idx) => ({
      event_id: `nba-hist-${idx}`,
      workflow_id: `wf-hist-${idx}`,
      win_prob_home: 0.72,
      sport: 'basketball_nba',
      result: { outcome: idx < 8 ? 'win' : 'loss', home_win: idx < 8 },
      judged_at: '2026-10-20T12:00:00Z'
    }));

    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('game_judgments?status=eq.final&brier=not.is.null')) {
        return new Response(JSON.stringify(settledRows), { status: 200 });
      }
      if (u.includes('game_judgments?game_date=') && init?.method === 'GET') {
        return new Response(
          JSON.stringify([
            {
              event_id: sampleGame.eventId,
              workflow_id: 'wf-live-celtics-1',
              win_prob_home: 0.68,
              sport: 'basketball_nba',
              home_team: 'Boston Celtics',
              away_team: 'New York Knicks',
              likely_winner: 'Boston Celtics',
              model_snapshot: {
                participating_seats: [...DEFAULT_MORNING_SWARM_SEATS],
                seat_picks: { 'Quant Proposer': 'home', 'Market Proposer': 'home' }
              }
            }
          ]),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    });

    const hydratedCount = await hydrateCalibrationFromSupabase(cfg, fetchMock as unknown as typeof fetch);
    expect(hydratedCount).toBe(10);

    const fit = fitCalibration(observationsForApp('duelodds'));
    expect(fit.sampleSize).toBeGreaterThanOrEqual(10);
    expect(fit.brier).toBeGreaterThan(0);

    const snap = computeModelSnapshot(sampleGame, 0.68, null, [...DEFAULT_MORNING_SWARM_SEATS]);
    expect(snap.participating_seats).toEqual([...DEFAULT_MORNING_SWARM_SEATS]);

    const settled = await gradeAndRecordFinalGames(
      cfg,
      [sampleGame],
      sampleGame.gameDate,
      fetchMock as unknown as typeof fetch
    );

    expect(settled).toHaveLength(1);
    expect(settled[0]?.outcome).toBe('win');
    const attributedSeats = ['Quant Proposer', 'Market Proposer'];
    expect(isPipelineAccuracyRole('GodView Compiler')).toBe(true);
    for (const seat of attributedSeats) {
      const rec = analystLedger.getRecord('duelodds', seat);
      expect(rec?.wins).toBe(1);
      const prof = globalSpecialistProfiler.getProfile(`duelodds:${seat}`);
      expect(prof?.accuracyWins).toBe(1);
    }
    expect(analystLedger.getRecord('duelodds', 'Risk Critic')).toBeUndefined();
    expect(analystLedger.getRecord('duelodds', 'GodView Compiler')).toBeUndefined();
    expect(analystLedger.getRecord('duelodds', 'Manager Node')).toBeUndefined();
  });

  it('hydrates calibration from scores/home_win when result.outcome now holds prediction correctness', async () => {
    const workflowId = 'wf-f1-hydrate-away-pick';
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            event_id: 'nba-f1-hydrate',
            workflow_id: workflowId,
            win_prob_home: 0.7,
            sport: 'basketball_nba',
            result: { outcome: 'loss', home_win: true, home_score: 110, away_score: 102, margin: 8 },
            brier: 0.09,
            judged_at: '2026-10-20T12:00:00Z'
          }
        ]),
        { status: 200 }
      )
    );

    const count = await hydrateCalibrationFromSupabase(cfg, fetchMock as unknown as typeof fetch);
    expect(count).toBe(1);
    const obs = observationsForApp('duelodds').find((row) => row.workflowId === workflowId);
    expect(obs?.outcome).toBe(1.0);
  });

  it('pulls game_judgments and line_snapshots on-demand via fetchOnDemandSupabaseContext', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('game_judgments?')) {
        return new Response(
          JSON.stringify([
            {
              event_id: 'nba-celtics-1',
              game_date: '2026-10-25',
              sport: 'NBA',
              home_team: 'Boston Celtics',
              away_team: 'New York Knicks',
              status: 'final',
              win_prob_home: 0.66,
              fair_spread: -4.5,
              brier: 0.115,
              result: { outcome: 'win' }
            }
          ]),
          { status: 200 }
        );
      }
      if (u.includes('line_snapshots?')) {
        return new Response(
          JSON.stringify([
            {
              event_id: 'nba-celtics-1',
              game_date: '2026-10-25',
              sport: 'NBA',
              book: 'DraftKings',
              spread: -5.5,
              total: 222.5,
              ml_home: -210,
              ml_away: 175,
              snapshot_at: '2026-10-25T23:00:00Z',
              is_baseline: false
            }
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const res = await fetchOnDemandSupabaseContext(
      cfg,
      { task: 'Analyze event_id=nba-celtics-1 Celtics vs Knicks', team: 'Celtics' },
      fetchMock as unknown as typeof fetch
    );

    expect(res.judgments).toHaveLength(1);
    expect(res.lineSnapshots).toHaveLength(1);
    expect(res.formattedBlock).toContain('[DUELODDS SUPABASE ON-DEMAND DATA PULL]');
    expect(res.formattedBlock).toContain('New York Knicks @ Boston Celtics');
    expect(res.formattedBlock).toContain('Spread=-5.5');
  });
});

