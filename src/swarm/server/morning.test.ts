import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { createSwarmServer } from './app.ts';
import {
  sanitizeDateStrings,
  getDefaultSlateDate,
  buildJudgePrompt,
  buildProposerPrompt,
  formatGameToColumnar,
  parseAndValidateJudgeOutput,
  computeModelSnapshot,
  deriveSeatPicksFromWorkflowEvents,
  extractSeatPicksFromModelSnapshot,
  resolveMorningSeatPick,
  partitionSlateGames,
  upsertGameJudgment,
  gradeAndRecordFinalGames,
  runMorningSlate,
  buildDefaultAgents,
  JUDGE_MANAGER_INSTRUCTION,
  type SlateGame,
  type SupabaseConfig
} from '../morning/index.ts';
import { observationsForApp } from '../feedback/probabilityCalibration.ts';
import type { MorningJudgeOutput } from '../morning/types.ts';

describe('Morning Slate Engine - Unit & Integration Tests', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Date Sanitation & Columnar Formatting', () => {
    it('generates valid Central Time default date', () => {
      const defaultDate = getDefaultSlateDate();
      expect(defaultDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('sanitizes various date formats', () => {
      const s1 = sanitizeDateStrings('2026-10-15');
      expect(s1.gameDate).toBe('2026-10-15');
      expect(s1.espnDate).toBe('20261015');

      const s2 = sanitizeDateStrings('20261015');
      expect(s2.gameDate).toBe('2026-10-15');
      expect(s2.espnDate).toBe('20261015');
    });

    it('formats game data into columnar string without prior verdict', () => {
      const mockGame: SlateGame = {
        eventId: 'nhl-401892506',
        sport: 'icehockey_nhl',
        league: 'nhl',
        homeTeam: 'Chicago Blackhawks',
        awayTeam: 'Detroit Red Wings',
        commenceTime: '2026-10-15T23:00:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: null,
        oddsSnapshot: {
          provider: 'DraftKings',
          details: 'CHI -1.5',
          overUnder: 6.0,
          spread: -1.5,
          homeMoneyLine: -130,
          awayMoneyLine: 110
        }
      };

      const columnar = formatGameToColumnar(mockGame);
      expect(columnar).toContain('#GAME:EVENT_ID|SPORT|MATCHUP|COMMENCE|WEATHER|POSTED_ODDS');
      expect(columnar).toContain('nhl-401892506');
      expect(columnar).toContain('Detroit Red Wings @ Chicago Blackhawks');
      expect(columnar).not.toContain('verdict');
      expect(columnar).not.toContain('prior');
    });

    it('builds judge prompt without prior verdict', () => {
      const mockGame: SlateGame = {
        eventId: 'nfl-401765432',
        sport: 'americanfootball_nfl',
        league: 'nfl',
        homeTeam: 'Kansas City Chiefs',
        awayTeam: 'Denver Broncos',
        commenceTime: '2026-10-15T18:00:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: { displayValue: 'Clear', temperature: 65 },
        oddsSnapshot: { details: 'KC -7.0', spread: -7.0, overUnder: 47.5 }
      };

      const prompt = buildJudgePrompt(mockGame);
      expect(prompt).toContain('Denver Broncos @ Kansas City Chiefs');
      expect(prompt).toContain('OUTPUT REQUIREMENT');
      expect(prompt).toContain('STRICT CONVENTIONS');
      expect(prompt).not.toContain('priorVerdict');
    });

    it('builds proposer prompt with board and baseline but without JSON pick contract', () => {
      const mockGame: SlateGame = {
        eventId: 'nfl-401765432',
        sport: 'americanfootball_nfl',
        league: 'nfl',
        homeTeam: 'Kansas City Chiefs',
        awayTeam: 'Denver Broncos',
        commenceTime: '2026-10-15T18:00:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: { displayValue: 'Clear', temperature: 65 },
        oddsSnapshot: { details: 'KC -7.0', spread: -7.0, overUnder: 47.5 }
      };

      const prompt = buildProposerPrompt(mockGame);
      expect(prompt).toContain('Denver Broncos @ Kansas City Chiefs');
      expect(prompt).toContain('POSTED BOARD: KC -7.0');
      expect(prompt).not.toContain('OUTPUT REQUIREMENT');
      expect(prompt).not.toContain('STRICT CONVENTIONS');
      expect(prompt).not.toContain('"likelyWinner"');
    });
  });

  describe('Default Agent Construction & Provider Key Guard', () => {
    it('returns empty array when no provider keys are in env', () => {
      const agents = buildDefaultAgents({});
      expect(agents).toEqual([]);
    });

    it('includes all 4 agents when GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, and COHERE_API_KEY exist', () => {
      const agents = buildDefaultAgents({
        GEMINI_API_KEY: 'test-gemini',
        GROQ_API_KEY: 'test-groq',
        OPENROUTER_API_KEY: 'test-openrouter',
        COHERE_API_KEY: 'test-cohere'
      });

      expect(agents.length).toBe(4);
      expect(agents).toEqual([
        { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.1-flash-lite' },
        { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
        { id: 'manager', role: 'GodView Compiler', provider: 'cohere', model: 'command-a-03-2025' }
      ]);
    });

    it('does not create a manager agent from a legacy MISTRAL_API_KEY', () => {
      const agents = buildDefaultAgents({ MISTRAL_API_KEY: 'test-mistral' });
      expect(agents).toEqual([]);
    });

    it('filters out agents whose provider key is missing', () => {
      const agents = buildDefaultAgents({
        GEMINI_API_KEY: 'test-gemini'
      });

      expect(agents.length).toBe(1);
      expect(agents[0]?.id).toBe('a1');
      expect(agents[0]?.provider).toBe('gemini');
    });
  });

  describe('Judge Output Parsing & Model Snapshots', () => {
    it('parses valid judge JSON and clamps probabilities', () => {
      const rawJson = JSON.stringify({
        likelyWinner: 'Chicago Blackhawks',
        winProbHome: 0.62,
        winProbAway: 0.38,
        fairSpread: -1.5,
        fairTotal: 6.0,
        totalLean: 'over',
        arguments: [
          { claim: 'Strong home record', advocate: 'quant', weight: 'high' }
        ],
        invalidationConditions: ['Starting goalie scratch']
      });

      const parsed = parseAndValidateJudgeOutput(
        rawJson,
        'Chicago Blackhawks',
        'Detroit Red Wings',
        'icehockey_nhl',
        'wf-test-123'
      );

      expect(parsed).not.toBeNull();
      expect(parsed?.likelyWinner).toBe('Chicago Blackhawks');
      expect(parsed?.winProbHome).toBe(0.62);
      expect(parsed?.winProbAway).toBe(0.38);
      expect(parsed?.fairSpread).toBe(-1.5);
      expect(parsed?.fairTotal).toBe(6.0);
      expect(parsed?.totalLean).toBe('over');
      expect(parsed?.workflowId).toBe('wf-test-123');
      expect(parsed?.arguments.length).toBe(1);
    });

    it('handles markdown fences in judge response', () => {
      const rawText = `Here is the verdict:
\`\`\`json
{
  "likelyWinner": "Detroit Red Wings",
  "winProbHome": 0.40,
  "winProbAway": 0.60,
  "fairSpread": 1.5,
  "fairTotal": 5.5,
  "totalLean": "under",
  "arguments": []
}
\`\`\``;

      const parsed = parseAndValidateJudgeOutput(
        rawText,
        'Chicago Blackhawks',
        'Detroit Red Wings',
        'icehockey_nhl',
        'wf-456'
      );

      expect(parsed).not.toBeNull();
      expect(parsed?.likelyWinner).toBe('Detroit Red Wings');
      expect(parsed?.winProbHome).toBe(0.40);
      expect(parsed?.fairSpread).toBe(1.5);
    });

    it('computes model snapshot correctly', () => {
      const mockGame: SlateGame = {
        eventId: 'nba-401584000',
        sport: 'basketball_nba',
        league: 'nba',
        homeTeam: 'Los Angeles Lakers',
        awayTeam: 'Boston Celtics',
        commenceTime: '2026-10-15T02:30:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: null,
        oddsSnapshot: { spread: -3.5, overUnder: 224.5 }
      };

      const snapshot = computeModelSnapshot(mockGame, 0.58);
      expect(snapshot.model_win_prob_home).toBe(0.58);
      expect(snapshot.projected_margin).toBe(3.5);
      expect(snapshot.projected_total).toBe(224.5);
      expect(snapshot.derived_from).toBe('swarm_analysis_composite');
    });

    it('stores seat_picks derived from seat completion events and verdict_v1 seatVotes fallback', () => {
      const game: SlateGame = {
        eventId: 'nba-f1-seat-picks',
        sport: 'basketball_nba',
        league: 'nba',
        homeTeam: 'Boston Celtics',
        awayTeam: 'New York Knicks',
        commenceTime: '2026-10-15T02:30:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: null,
        oddsSnapshot: { spread: -3.5, overUnder: 224.5 }
      };
      const seats = ['Quant Proposer', 'Market Proposer', 'Risk Critic'];
      const fromEvents = deriveSeatPicksFromWorkflowEvents(
        [
          { agentRole: 'Quant Proposer', action: 'Completed execution', output: { winProbHome: 0.62 } },
          { agentRole: 'Market Proposer', action: 'Completed execution', output: { likelyWinner: 'New York Knicks' } },
          { agentRole: 'Risk Critic', action: 'Completed execution', output: { side: 'away' } }
        ],
        seats,
        game
      );
      expect(fromEvents).toEqual({ 'Quant Proposer': 'home', 'Market Proposer': 'away' });

      const fromVerdict = deriveSeatPicksFromWorkflowEvents([], seats, game, {
        verdict_v1: {
          picks: [{
            eventId: game.eventId,
            seatVotes: [
              { seat: 'Quant Proposer', prob: 0.58 },
              { seat: 'Market Proposer', prob: 0.42 },
              { seat: 'Risk Critic', prob: 0.3 }
            ]
          }]
        }
      });
      expect(fromVerdict).toEqual({ 'Quant Proposer': 'home', 'Market Proposer': 'away' });

      const snapshot = computeModelSnapshot(game, 0.58, null, seats, fromEvents);
      expect(snapshot.seat_picks).toEqual(fromEvents);
    });

    it('attributes seat probabilities to the side each seat picked (L65)', () => {
      const game: SlateGame = {
        eventId: 'nba-l65-seat-attribution',
        sport: 'basketball_nba',
        league: 'nba',
        homeTeam: 'Boston Celtics',
        awayTeam: 'New York Knicks',
        commenceTime: '2026-10-15T02:30:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: null,
        oddsSnapshot: { spread: -3.5, overUnder: 224.5 }
      };
      const seats = ['Quant Proposer', 'Market Proposer'];

      const awayVerdict = deriveSeatPicksFromWorkflowEvents([], seats, game, {
        verdict_v1: {
          picks: [{
            eventId: game.eventId,
            side: 'Away ML',
            seatVotes: [{ seat: 'Quant Proposer', prob: 0.62 }]
          }]
        }
      });
      expect(awayVerdict).toEqual({ 'Quant Proposer': 'away' });

      const homeVerdict = deriveSeatPicksFromWorkflowEvents([], seats, game, {
        verdict_v1: {
          picks: [{
            eventId: game.eventId,
            side: 'Home ML',
            seatVotes: [{ seat: 'Quant Proposer', prob: 0.62 }]
          }]
        }
      });
      expect(homeVerdict).toEqual({ 'Quant Proposer': 'home' });

      const explicitVoteSides = deriveSeatPicksFromWorkflowEvents([], seats, game, {
        verdict_v1: {
          picks: [{
            eventId: game.eventId,
            seatVotes: [
              { seat: 'Quant Proposer', side: 'away', prob: 0.62, homeProbability: 0.38, awayProbability: 0.62 },
              { seat: 'Market Proposer', side: 'home', prob: 0.62, homeProbability: 0.62, awayProbability: 0.38 }
            ]
          }]
        }
      });
      expect(explicitVoteSides).toEqual({ 'Quant Proposer': 'away', 'Market Proposer': 'home' });

      expect(
        extractSeatPicksFromModelSnapshot(
          {
            seat_votes: [
              { seat: 'Quant Proposer', side: 'away', prob: 0.62, homeProbability: 0.38, awayProbability: 0.62 },
              { seat: 'Market Proposer', side: 'home', prob: 0.62, homeProbability: 0.62, awayProbability: 0.38 }
            ]
          },
          game.homeTeam,
          game.awayTeam
        )
      ).toEqual({ 'Quant Proposer': 'away', 'Market Proposer': 'home' });

      expect(resolveMorningSeatPick({ side: 'away', winProbHome: 0.62 }, game.homeTeam, game.awayTeam)).toBe('away');
      expect(resolveMorningSeatPick({ side: 'home', winProbHome: 0.62 }, game.homeTeam, game.awayTeam)).toBe('home');
    });

    it('returns null if winProbHome is missing, not a number, or outside 0.01-0.99', () => {
      // missing winProbHome
      expect(parseAndValidateJudgeOutput({ fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      // non-number winProbHome
      expect(parseAndValidateJudgeOutput({ winProbHome: 'invalid', fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      // winProbHome <= 0
      expect(parseAndValidateJudgeOutput({ winProbHome: 0, fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      expect(parseAndValidateJudgeOutput({ winProbHome: -0.5, fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      // winProbHome >= 1
      expect(parseAndValidateJudgeOutput({ winProbHome: 1.0, fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      expect(parseAndValidateJudgeOutput({ winProbHome: 1.5, fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      // outside 0.01 - 0.99
      expect(parseAndValidateJudgeOutput({ winProbHome: 0.005, fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
      expect(parseAndValidateJudgeOutput({ winProbHome: 0.995, fairSpread: -3.5 }, 'Home', 'Away')).toBeNull();
    });

    it('returns null if fairSpread is missing or not a number', () => {
      // missing fairSpread
      expect(parseAndValidateJudgeOutput({ winProbHome: 0.55 }, 'Home', 'Away')).toBeNull();
      // non-number fairSpread
      expect(parseAndValidateJudgeOutput({ winProbHome: 0.55, fairSpread: 'xyz' }, 'Home', 'Away')).toBeNull();
    });

    it('does not invent 0.5 or 0 when standard manager UI components payload is passed', () => {
      const managerUiOutput = {
        ui_title: 'Executive Swarm Synthesis',
        components: [
          {
            type: 'InsightList',
            props: {
              title: 'Key Insights',
              insights: [{ type: 'positive', message: 'Home team has advantage' }]
            }
          }
        ]
      };

      const result = parseAndValidateJudgeOutput(managerUiOutput, 'Chiefs', 'Broncos');
      expect(result).toBeNull();
    });

    it('extracts candidate judge JSON from object properties and nested components', () => {
      // Direct object with winProbHome and fairSpread
      const directObj = {
        likelyWinner: 'Chiefs',
        winProbHome: 0.65,
        fairSpread: -6.5
      };
      const r1 = parseAndValidateJudgeOutput(directObj, 'Chiefs', 'Broncos');
      expect(r1).not.toBeNull();
      expect(r1?.winProbHome).toBe(0.65);
      expect(r1?.fairSpread).toBe(-6.5);
      expect(r1?.isExplicit).toBe(true);

      // Nested inside result string
      const nestedResult = {
        result: JSON.stringify({
          likelyWinner: 'Broncos',
          winProbHome: 0.45,
          fairSpread: 3.5
        })
      };
      const r2 = parseAndValidateJudgeOutput(nestedResult, 'Chiefs', 'Broncos');
      expect(r2).not.toBeNull();
      expect(r2?.winProbHome).toBe(0.45);
      expect(r2?.fairSpread).toBe(3.5);

      // Embedded inside components props insights message
      const insideComponent = {
        ui_title: 'Swarm Verdict',
        components: [
          {
            props: {
              insights: [
                {
                  message: '```json\n{"likelyWinner":"Chiefs","winProbHome":0.7,"fairSpread":-7.0}\n```'
                }
              ]
            }
          }
        ]
      };
      const r3 = parseAndValidateJudgeOutput(insideComponent, 'Chiefs', 'Broncos');
      expect(r3).not.toBeNull();
      expect(r3?.winProbHome).toBe(0.7);
      expect(r3?.fairSpread).toBe(-7.0);
    });

    it('allows valid explicit 50%/0 judgment when both fields are actually present in input', () => {
      const explicitFifty = {
        likelyWinner: 'Chiefs',
        winProbHome: 0.5,
        fairSpread: 0
      };
      const result = parseAndValidateJudgeOutput(explicitFifty, 'Chiefs', 'Broncos');
      expect(result).not.toBeNull();
      expect(result?.winProbHome).toBe(0.5);
      expect(result?.fairSpread).toBe(0);
      expect(result?.isExplicit).toBe(true);
    });
  });

  describe('Supabase Guard - Refusal of Default 50%/0', () => {
    const mockCfg: SupabaseConfig = {
      supabaseUrl: 'https://mock.supabase.co',
      supabaseServiceKey: 'mock-key'
    };

    const mockGame: SlateGame = {
      eventId: 'nfl-test-guard-1',
      sport: 'americanfootball_nfl',
      league: 'nfl',
      homeTeam: 'Cowboys',
      awayTeam: 'Eagles',
      commenceTime: '2026-10-15T18:00:00Z',
      gameDate: '2026-10-15',
      weatherSnapshot: null,
      oddsSnapshot: null
    };

    it('refuses to write 50%/0 judgment when isExplicit is false or missing', async () => {
      const defaultJudgment: MorningJudgeOutput = {
        likelyWinner: 'Cowboys',
        winProbHome: 0.5,
        winProbAway: 0.5,
        fairSpread: 0,
        fairTotal: null,
        totalLean: 'none' as const,
        arguments: [],
        invalidationConditions: [],
        dataAsOf: new Date().toISOString(),
        isExplicit: false
      };

      await expect(
        upsertGameJudgment(mockCfg, mockGame, defaultJudgment, {}, vi.fn())
      ).rejects.toThrow(/Refusing to write default 50%\/0 judgment/);
    });

    it('allows writing 50%/0 judgment when explicitly returned by judge', async () => {
      const explicitJudgment: MorningJudgeOutput = {
        likelyWinner: 'Cowboys',
        winProbHome: 0.5,
        winProbAway: 0.5,
        fairSpread: 0,
        fairTotal: null,
        totalLean: 'none' as const,
        arguments: [],
        invalidationConditions: [],
        dataAsOf: new Date().toISOString(),
        isExplicit: true
      };

      const mockFetch = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));

      await expect(
        upsertGameJudgment(mockCfg, mockGame, explicitJudgment, {}, mockFetch)
      ).resolves.toBeUndefined();

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('Supabase Partitioning & Line Snapshots', () => {
    const mockCfg: SupabaseConfig = {
      supabaseUrl: 'https://mock.supabase.co',
      supabaseServiceKey: 'mock-key'
    };

    it('skips swarm judgments and replaces direct or null rows', async () => {
      const games: SlateGame[] = [
        {
          eventId: 'nfl-1',
          sport: 'americanfootball_nfl',
          league: 'nfl',
          homeTeam: 'Team A',
          awayTeam: 'Team B',
          commenceTime: '2026-10-15T18:00:00Z',
          gameDate: '2026-10-15',
          weatherSnapshot: null,
          oddsSnapshot: null
        },
        {
          eventId: 'nfl-2',
          sport: 'americanfootball_nfl',
          league: 'nfl',
          homeTeam: 'Team C',
          awayTeam: 'Team D',
          commenceTime: '2026-10-15T18:00:00Z',
          gameDate: '2026-10-15',
          weatherSnapshot: null,
          oddsSnapshot: null
        },
        {
          eventId: 'nfl-3',
          sport: 'americanfootball_nfl',
          league: 'nfl',
          homeTeam: 'Team E',
          awayTeam: 'Team F',
          commenceTime: '2026-10-15T18:00:00Z',
          gameDate: '2026-10-15',
          weatherSnapshot: null,
          oddsSnapshot: null
        }
      ];

      // Mock Supabase returning existing rows:
      // nfl-1: swarm (should be skipped)
      // nfl-2: direct (should be replaced)
      // nfl-3: not present (should be judged)
      const mockFetch: typeof fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('game_judgments?game_date=')) {
          return new Response(JSON.stringify([
            { event_id: 'nfl-1', judge_source: 'swarm', status: 'judged' },
            { event_id: 'nfl-2', judge_source: 'direct', status: 'judged' }
          ]), { status: 200 });
        }
        return new Response(null, { status: 200 });
      });

      const { gamesToJudge, gamesToReplace, skippedCount } = await partitionSlateGames(
        mockCfg,
        games,
        '2026-10-15',
        mockFetch
      );

      expect(skippedCount).toBe(1);
      expect(gamesToReplace.map(g => g.eventId)).toEqual(['nfl-2']);
      expect(gamesToJudge.map(g => g.eventId)).toEqual(['nfl-3']);
    });

  });

  describe('Final Game Settlement & Calibration Feedback', () => {
    it('records probability observation with win_prob_home and appId duelodds', async () => {
      const mockCfg: SupabaseConfig = {
        supabaseUrl: 'https://mock.supabase.co',
        supabaseServiceKey: 'mock-key'
      };

      const games: SlateGame[] = [
        {
          eventId: 'nhl-final-1',
          sport: 'icehockey_nhl',
          league: 'nhl',
          homeTeam: 'Avalanche',
          awayTeam: 'Stars',
          commenceTime: '2026-10-15T01:00:00Z',
          gameDate: '2026-10-15',
          weatherSnapshot: null,
          oddsSnapshot: null,
          rawEvent: {
            completed: true,
            homeScore: 4,
            awayScore: 2
          }
        }
      ];

      const mockFetch: typeof fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('game_judgments?game_date=') && init?.method === 'GET') {
          return new Response(JSON.stringify([{
            event_id: 'nhl-final-1',
            workflow_id: 'wf-learn-999',
            win_prob_home: 0.65,
            sport: 'icehockey_nhl',
            home_team: 'Avalanche',
            away_team: 'Stars',
            likely_winner: 'Avalanche'
          }]), { status: 200 });
        }
        if (url.includes('game_judgments?') && init?.method === 'PATCH') {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 200 });
      });

      const settled = await gradeAndRecordFinalGames(mockCfg, games, '2026-10-15', mockFetch);
      expect(settled.length).toBe(1);
      expect(settled[0]?.outcome).toBe('win');
      expect(settled[0]?.workflowId).toBe('wf-learn-999');
      expect(settled[0]?.winProbHome).toBe(0.65);

      const duelObs = observationsForApp('duelodds');
      const found = duelObs.find(o => o.workflowId === 'wf-learn-999');
      expect(found).toBeDefined();
      expect(found?.predictedProbability).toBe(0.65);
      expect(found?.outcome).toBe(1.0);
    });
  });

  describe('POST /api/swarm/morning Route Endpoint', () => {
    let app: any;

    beforeEach(() => {
      const baseApp = createSwarmServer({
        defaultSettings: { appId: 'duelodds' }
      });

      app = new Hono();
      app.use('*', async (c: any, next: any) => {
        c.set('callerAppId', 'duelodds');
        c.env = {
          SWARM_APP_TOKENS: 'duelodds:test-token-123',
          SWARM_AUTH_REQUIRED: 'true',
          GEMINI_API_KEY: 'test-gemini-key'
        };
        await next();
      });
      app.route('/', baseApp);
    });

    it('returns structured batch output without direct fallback', async () => {
      const req = new Request('http://localhost/api/swarm/morning', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token-123'
        },
        body: JSON.stringify({ date: '2026-10-15' })
      });

      // Mock fetch for ESPN and Supabase
      globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('apis/site/v2/sports/')) {
          return new Response(JSON.stringify({ events: [] }), { status: 200 });
        }
        return new Response(null, { status: 200 });
      });

      const res = await app.fetch(req);
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json).toHaveProperty('ok', true);
      expect(json).toHaveProperty('gameDate', '2026-10-15');
      expect(json).toHaveProperty('judged', 0);
      expect(json).toHaveProperty('replaced', 0);
      expect(json).toHaveProperty('skipped', 0);
      expect(json).toHaveProperty('snapshots', 0);
      expect(json).toHaveProperty('errors');
      expect(Array.isArray(json.errors)).toBe(true);
    });

    it('records error and avoids direct fallback when swarm analysis fails', async () => {
      const mockGame: SlateGame = {
        eventId: 'nfl-fail-1',
        sport: 'americanfootball_nfl',
        league: 'nfl',
        homeTeam: 'Cowboys',
        awayTeam: 'Eagles',
        commenceTime: '2026-10-15T18:00:00Z',
        gameDate: '2026-10-15',
        weatherSnapshot: null,
        oddsSnapshot: { details: 'DAL -3.0', spread: -3.0, overUnder: 48.0 }
      };

      const failingExecuteWorkflow = vi.fn().mockRejectedValue(new Error('Swarm provider 429 rate limit'));

      const mockFetch: typeof fetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('/sports/football/nfl/')) {
          return new Response(JSON.stringify({
            events: [{
              id: 'fail-1',
              date: '2026-10-15T18:00:00Z',
              competitions: [{
                competitors: [
                  { homeAway: 'home', team: { displayName: 'Cowboys' } },
                  { homeAway: 'away', team: { displayName: 'Eagles' } }
                ],
                odds: [{ details: 'DAL -3.0', spread: -3.0, overUnder: 48.0 }]
              }]
            }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      });

      const result = await runMorningSlate({
        dateInput: '2026-10-15',
        env: { GEMINI_API_KEY: 'test-gemini-key' },
        fetchFn: mockFetch,
        executeWorkflowFn: failingExecuteWorkflow
      });

      expect(result.ok).toBe(false);
      expect(result.errors.length).toBe(1);
      expect(result.errors[0]?.eventId).toBe('nfl-fail-1');
      expect(result.errors[0]?.error).toContain('Swarm provider 429 rate limit');
      expect(result.judged).toBe(0);
      expect(result.replaced).toBe(0);
    });

    it('halts and returns single error without looping slate when all provider keys are missing', async () => {
      const mockFetch = vi.fn();
      const mockExecuteWorkflow = vi.fn();

      const result = await runMorningSlate({
        dateInput: '2026-10-15',
        env: {},
        fetchFn: mockFetch,
        executeWorkflowFn: mockExecuteWorkflow
      });

      expect(result.ok).toBe(false);
      expect(result.judged).toBe(0);
      expect(result.errors.length).toBe(1);
      expect(result.errors[0]?.eventId).toBe('slate');
      expect(result.errors[0]?.error).toContain('No active LLM provider keys found');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    });

    it('passes default agents and duelodds originApp to executeWorkflowFn', async () => {
      let capturedParams: any = null;
      const mockExecuteWorkflow = vi.fn().mockImplementation(async (params: any) => {
        capturedParams = params;
        return {
          workflowId: 'wf-test-agents-1',
          finalAnalysis: JSON.stringify({
            likelyWinner: 'Cowboys',
            winProbHome: 0.55,
            winProbAway: 0.45,
            fairSpread: -3.0,
            fairTotal: 48.0,
            totalLean: 'none',
            arguments: []
          })
        };
      });

      const mockFetch: typeof fetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('/sports/football/nfl/')) {
          return new Response(JSON.stringify({
            events: [{
              id: 'game-1',
              date: '2026-10-15T18:00:00Z',
              competitions: [{
                competitors: [
                  { homeAway: 'home', team: { displayName: 'Cowboys' } },
                  { homeAway: 'away', team: { displayName: 'Eagles' } }
                ],
                odds: [{ details: 'DAL -3.0', spread: -3.0, overUnder: 48.0 }]
              }]
            }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      });

      const result = await runMorningSlate({
        dateInput: '2026-10-15',
        env: {
          GEMINI_API_KEY: 'gemini-key',
          GROQ_API_KEY: 'groq-key',
          OPENROUTER_API_KEY: 'openrouter-key',
          COHERE_API_KEY: 'cohere-key'
        },
        fetchFn: mockFetch,
        executeWorkflowFn: mockExecuteWorkflow
      });

      expect(result.ok).toBe(true);
      expect(result.judged).toBe(1);
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
      expect(capturedParams).not.toBeNull();
      expect(capturedParams.originApp).toBe('duelodds');
      expect(capturedParams.callerAppId).toBe('duelodds');
      expect(capturedParams.settings.responseSchema).toBe('morning_judge');
      expect(capturedParams.settings.managerInstruction).toBe(JUDGE_MANAGER_INSTRUCTION);
      expect(capturedParams.settings.agents).toEqual([
        { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.1-flash-lite' },
        { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
        { id: 'manager', role: 'GodView Compiler', provider: 'cohere', model: 'command-a-03-2025' }
      ]);
    });

    it('skips upsert, pushes error, and does not count judged/replaced when judge output is missing winProbHome or fairSpread', async () => {
      const mockFetch: typeof fetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('/sports/football/nfl/')) {
          return new Response(JSON.stringify({
            events: [{
              id: 'game-unjudged-1',
              date: '2026-10-15T18:00:00Z',
              competitions: [{
                competitors: [
                  { homeAway: 'home', team: { displayName: 'Cowboys' } },
                  { homeAway: 'away', team: { displayName: 'Eagles' } }
                ],
                odds: [{ details: 'DAL -3.0', spread: -3.0, overUnder: 48.0 }]
              }]
            }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      });

      // Swarm returns manager UI without winProbHome or fairSpread
      const mockExecuteWorkflow = vi.fn().mockResolvedValue({
        workflowId: 'wf-no-prob',
        finalAnalysis: {
          ui_title: 'Executive Swarm Synthesis',
          components: [{ type: 'InsightList', props: { title: 'Insights', insights: [] } }]
        }
      });

      const result = await runMorningSlate({
        dateInput: '2026-10-15',
        env: { GEMINI_API_KEY: 'test-key' },
        fetchFn: mockFetch,
        executeWorkflowFn: mockExecuteWorkflow
      });

      expect(result.ok).toBe(false);
      expect(result.judged).toBe(0);
      expect(result.replaced).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.eventId).toBe('nfl-game-unjudged-1');
      expect(result.errors[0]?.error).toContain('judge output missing, malformed or inconsistent after 2 attempts');
      expect(result.errors[0]?.error).toContain('missing winProbHome/fairSpread');
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(2);
    });

    it('enforces single Groq seat rule when multiple Groq agents are configured', async () => {
      let capturedParams: any = null;
      const mockExecuteWorkflow = vi.fn().mockImplementation(async (params: any) => {
        capturedParams = params;
        return {
          workflowId: 'wf-single-groq',
          finalAnalysis: {
            likelyWinner: 'Cowboys',
            winProbHome: 0.6,
            fairSpread: -3.0
          }
        };
      });

      const mockFetch: typeof fetch = vi.fn().mockImplementation(async (url: string) => {
        if (String(url).includes('/sports/football/nfl/')) {
          return new Response(JSON.stringify({
            events: [{
              id: 'game-1',
              date: '2026-10-15T18:00:00Z',
              competitions: [{
                competitors: [
                  { homeAway: 'home', team: { displayName: 'Cowboys' } },
                  { homeAway: 'away', team: { displayName: 'Eagles' } }
                ],
                odds: [{ details: 'DAL -3.0', spread: -3.0, overUnder: 48.0 }]
              }]
            }]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      });

      const result = await runMorningSlate({
        dateInput: '2026-10-15',
        env: {
          GEMINI_API_KEY: 'gemini-key',
          GROQ_API_KEY: 'groq-key',
          OPENROUTER_API_KEY: 'openrouter-key',
          COHERE_API_KEY: 'cohere-key'
        },
        fetchFn: mockFetch,
        executeWorkflowFn: mockExecuteWorkflow
      });

      expect(result.ok).toBe(true);
      const groqAgents = capturedParams.settings.agents.filter(
        (a: any) => a.provider === 'groq' || a.model.includes('gpt-oss')
      );
      expect(groqAgents.length).toBe(1);
      expect(groqAgents[0].role).toBe('Market Proposer');
      expect(groqAgents[0].model).toBe('openai/gpt-oss-120b');
    });
  });
});
