import { describe, it, expect, afterEach, vi } from "vitest";
import {
  gradeAndRecordFinalGames,
  runMorningSlate,
  type SlateGame,
  type SupabaseConfig,
} from "../morning/index.ts";
import { analystLedger } from "../feedback.ts";
import { globalSpecialistProfiler } from "../loadBalancer.ts";
import { observationsForApp } from "../feedback/probabilityCalibration.ts";

const cfg: SupabaseConfig = {
  supabaseUrl: "https://mock.supabase.co",
  supabaseServiceKey: "mock-key",
};

describe("Morning write-error hotfix", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("line_snapshots read-only guard", () => {
    it("runMorningSlate reads line_snapshots history and sends zero line_snapshots writes", async () => {
      const calls: Array<{ url: string; method: string }> = [];
      const fetchFn = vi
        .fn()
        .mockImplementation(async (url: string, init?: RequestInit) => {
          const u = String(url);
          const method = String(init?.method || "GET").toUpperCase();
          calls.push({ url: u, method });
          if (u.includes("/sports/football/nfl/")) {
            return new Response(
              JSON.stringify({
                events: [
                  {
                    id: "401908945",
                    date: "2026-10-16T23:30:00Z",
                    competitions: [
                      {
                        competitors: [
                          { homeAway: "home", team: { displayName: "Cowboys" } },
                          { homeAway: "away", team: { displayName: "Eagles" } },
                        ],
                        odds: [
                          {
                            provider: { name: "DraftKings" },
                            spread: -4.5,
                            overUnder: 48.0,
                            homeMoneyLine: -180,
                            awayMoneyLine: 155,
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (u.includes("apis/site/v2/sports/")) {
            return new Response(JSON.stringify({ events: [] }), { status: 200 });
          }
          if (u.includes("/rest/v1/") && method === "GET") {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          return new Response(null, { status: method === "PATCH" ? 204 : 201 });
        });
      const executeWorkflowFn = vi.fn().mockResolvedValue({
        workflowId: "wf-readonly-guard",
        finalAnalysis: JSON.stringify({
          likelyWinner: "Cowboys",
          winProbHome: 0.56,
          winProbAway: 0.44,
          fairSpread: -4.5,
          fairTotal: 48.0,
          totalLean: "none",
          arguments: [],
        }),
      });

      const result = await runMorningSlate({
        dateInput: "2026-10-16",
        env: {
          GEMINI_API_KEY: "test-gemini-key",
          SUPABASE_URL: cfg.supabaseUrl,
          SUPABASE_SERVICE_ROLE_KEY: cfg.supabaseServiceKey,
        },
        fetchFn: fetchFn as unknown as typeof fetch,
        executeWorkflowFn,
      });

      expect(result.ok).toBe(true);
      expect(result.judged).toBe(1);
      expect(result.snapshots).toBe(0);
      const lineCalls = calls.filter((c) =>
        c.url.includes("/rest/v1/line_snapshots"),
      );
      expect(lineCalls.some((c) => c.method === "GET")).toBe(true);
      expect(
        lineCalls.filter((c) => c.method !== "GET" && c.method !== "HEAD"),
      ).toEqual([]);
    });
  });

  describe("game_judgments settle PATCH (PGRST204 final_result)", () => {
    const finalGame = (
      eventId: string,
      homeScore: number,
      awayScore: number,
    ): SlateGame => ({
      eventId,
      sport: "icehockey_nhl",
      league: "nhl",
      homeTeam: "Avalanche",
      awayTeam: "Stars",
      commenceTime: "2026-10-15T01:00:00Z",
      gameDate: "2026-10-15",
      weatherSnapshot: null,
      oddsSnapshot: null,
      rawEvent: { completed: true, homeScore, awayScore },
    });

    /** Supabase mock that rejects unknown game_judgments columns the way PostgREST does (PGRST204). */
    function judgmentsFetch(judgments: any[]) {
      const patches: any[] = [];
      const fetchFn = vi
        .fn()
        .mockImplementation(async (url: string, init?: RequestInit) => {
          if (
            String(url).includes("game_judgments?game_date=") &&
            init?.method === "GET"
          ) {
            return new Response(JSON.stringify(judgments), { status: 200 });
          }
          if (
            String(url).includes("game_judgments?") &&
            init?.method === "PATCH"
          ) {
            const body = JSON.parse(String(init.body));
            const allowed = new Set(["status", "result", "brier"]);
            const bad = Object.keys(body).find((k) => !allowed.has(k));
            if (bad) {
              return new Response(
                JSON.stringify({
                  code: "PGRST204",
                  message: `Could not find the '${bad}' column of 'game_judgments'`,
                }),
                { status: 400 },
              );
            }
            patches.push({ url: String(url), body });
            return new Response(null, { status: 204 });
          }
          return new Response(null, { status: 200 });
        });
      return { patches, fetchFn: fetchFn as unknown as typeof fetch };
    }

    const judgment = (eventId: string, winProbHome: any, extra: Record<string, any> = {}) => ({
      event_id: eventId,
      workflow_id: `wf-hotfix-${eventId}`,
      win_prob_home: winProbHome,
      sport: "icehockey_nhl",
      home_team: "Avalanche",
      away_team: "Stars",
      likely_winner: "Avalanche",
      ...extra,
    });

    it("writes status final + result {home_score, away_score, home_win, margin, total, outcome, settled_at} + brier, never final_result", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const m = judgmentsFetch([judgment("nhl-401892506", 0.7)]);
      const settled = await gradeAndRecordFinalGames(
        cfg,
        [finalGame("nhl-401892506", 4, 2)],
        "2026-10-15",
        m.fetchFn,
      );

      expect(settled).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
      expect(m.patches).toHaveLength(1);
      const { url, body } = m.patches[0];
      expect(url).toContain(
        "game_judgments?game_date=eq.2026-10-15&event_id=eq.nhl-401892506",
      );
      expect(body).not.toHaveProperty("final_result");
      expect(body.status).toBe("final");
      expect(body.result).toMatchObject({
        home_score: 4,
        away_score: 2,
        home_win: true,
        margin: 2,
        total: 6,
        outcome: "win",
      });
      expect(Object.keys(body.result).sort()).toEqual([
        "away_score",
        "home_score",
        "home_win",
        "margin",
        "outcome",
        "settled_at",
        "total",
      ]);
      expect(Number.isNaN(Date.parse(body.result.settled_at))).toBe(false);
      expect(body.brier).toBeCloseTo(0.09, 3);
    });

    it("a home loss: home_win false, negative margin, brier on (p - 0)^2", async () => {
      const m = judgmentsFetch([judgment("nhl-401892507", 0.6)]);
      await gradeAndRecordFinalGames(
        cfg,
        [finalGame("nhl-401892507", 1, 3)],
        "2026-10-15",
        m.fetchFn,
      );
      expect(m.patches[0].body.result).toMatchObject({
        home_win: false,
        margin: -2,
        total: 4,
        outcome: "loss",
      });
      expect(m.patches[0].body.brier).toBeCloseTo(0.36, 3);
    });

    it("a push/tie: calculates brier against 0.5 neutrality instead of 0", async () => {
      const m = judgmentsFetch([judgment("nhl-401892510", 0.6)]);
      await gradeAndRecordFinalGames(
        cfg,
        [finalGame("nhl-401892510", 3, 3)],
        "2026-10-15",
        m.fetchFn,
      );
      expect(m.patches[0].body.result).toMatchObject({
        home_win: false,
        margin: 0,
        total: 6,
        outcome: "push",
      });
      expect(m.patches[0].body.brier).toBeCloseTo(0.01, 3);
    });

    it("brier is rounded to 3 decimals, like the DuelOdds Worker grader", async () => {
      const m = judgmentsFetch([judgment("nhl-401892508", 0.6543)]);
      await gradeAndRecordFinalGames(
        cfg,
        [finalGame("nhl-401892508", 5, 1)],
        "2026-10-15",
        m.fetchFn,
      );
      const expected = Math.round(Math.pow(0.6543 - 1, 2) * 1000) / 1000;
      expect(m.patches[0].body.brier).toBe(expected);
    });

    it("a non-numeric win_prob_home gives brier null (not NaN), and the row is still marked final with a result", async () => {
      const m = judgmentsFetch([judgment("nhl-401892509", "n/a")]);
      await gradeAndRecordFinalGames(
        cfg,
        [finalGame("nhl-401892509", 2, 2)],
        "2026-10-15",
        m.fetchFn,
      );
      expect(m.patches).toHaveLength(1);
      expect(m.patches[0].body.brier).toBeNull();
      expect(m.patches[0].body.result).toMatchObject({
        home_win: false,
        margin: 0,
        total: 4,
        outcome: "push",
      });
    });

    it("home win with one away seat pick: workflow loss, calibration target 1.0, each seat uses its own pick", async () => {
      analystLedger.clear();
      globalSpecialistProfiler.reset();
      const eventId = "nhl-f1-away-pick";
      const m = judgmentsFetch([
        judgment(eventId, 0.7, {
          likely_winner: "Stars",
          model_snapshot: {
            participating_seats: ["Quant Proposer", "Market Proposer", "Risk Critic", "GodView Compiler"],
            seat_picks: { "Quant Proposer": "home", "Market Proposer": "away" },
          },
        }),
      ]);
      const settled = await gradeAndRecordFinalGames(
        cfg,
        [finalGame(eventId, 4, 2)],
        "2026-10-15",
        m.fetchFn,
      );

      expect(settled).toHaveLength(1);
      expect(settled[0]).toMatchObject({
        outcome: "loss",
        predictionCorrect: false,
        probabilityOutcome: "win",
        homeWin: true,
        attributedSeats: ["Quant Proposer", "Market Proposer"],
      });
      expect(settled[0]?.seatOutcomes).toEqual([
        { seat: "Quant Proposer", outcome: "win" },
        { seat: "Market Proposer", outcome: "loss" },
      ]);
      expect(m.patches[0].body.result.outcome).toBe("loss");
      expect(m.patches[0].body.result.home_win).toBe(true);

      const obs = observationsForApp("duelodds").find((row) => row.workflowId === `wf-hotfix-${eventId}`);
      expect(obs?.outcome).toBe(1.0);
      expect(analystLedger.getRecord("duelodds", "Quant Proposer")?.wins).toBe(1);
      expect(analystLedger.getRecord("duelodds", "Market Proposer")?.losses).toBe(1);
      expect(analystLedger.getRecord("duelodds", "Quant Specialist")).toBeUndefined();
      expect(analystLedger.getRecord("duelodds", "Risk Critic")).toBeUndefined();
    });

    it("home pick with home win: workflow win, predictionCorrect true, calibration target 1.0", async () => {
      analystLedger.clear();
      globalSpecialistProfiler.reset();
      const eventId = "nhl-f1-home-pick";
      const m = judgmentsFetch([
        judgment(eventId, 0.7, {
          likely_winner: "Avalanche",
          model_snapshot: { seat_picks: { "Quant Proposer": "home" } },
        }),
      ]);
      const settled = await gradeAndRecordFinalGames(
        cfg,
        [finalGame(eventId, 4, 2)],
        "2026-10-15",
        m.fetchFn,
      );
      expect(settled[0]).toMatchObject({
        outcome: "win",
        predictionCorrect: true,
        probabilityOutcome: "win",
        homeWin: true,
      });
      expect(analystLedger.getRecord("duelodds", "Quant Proposer")?.wins).toBe(1);
      const obs = observationsForApp("duelodds").find((row) => row.workflowId === `wf-hotfix-${eventId}`);
      expect(obs?.outcome).toBe(1.0);
    });

    it("no per-seat picks: credits no seat", async () => {
      analystLedger.clear();
      globalSpecialistProfiler.reset();
      const eventId = "nhl-f1-no-picks";
      const m = judgmentsFetch([judgment(eventId, 0.7)]);
      const settled = await gradeAndRecordFinalGames(
        cfg,
        [finalGame(eventId, 4, 2)],
        "2026-10-15",
        m.fetchFn,
      );
      expect(settled[0]?.attributedSeats).toEqual([]);
      expect(settled[0]?.seatOutcomes).toBeUndefined();
      expect(analystLedger.getMetrics()).toEqual({});
      expect(globalSpecialistProfiler.getAllProfiles("duelodds")).toEqual({});
    });

    it("L70: grading the same morning result twice keeps seat counts and ledger identical on retry", async () => {
      analystLedger.clear();
      globalSpecialistProfiler.reset();
      const eventId = "nhl-l70-retry";
      const m = judgmentsFetch([
        judgment(eventId, 0.7, {
          model_snapshot: {
            seat_picks: { "Quant Proposer": "home", "Market Proposer": "away" },
          },
        }),
      ]);
      const games = [finalGame(eventId, 4, 2)];

      const first = await gradeAndRecordFinalGames(cfg, games, "2026-10-15", m.fetchFn);
      expect(first).toHaveLength(1);
      const ledgerAfterFirst = analystLedger.export();
      const quantAfterFirst = globalSpecialistProfiler.getProfile("Quant Proposer", "duelodds");
      const marketAfterFirst = globalSpecialistProfiler.getProfile("Market Proposer", "duelodds");
      expect(quantAfterFirst?.accuracyWins).toBe(1);
      expect(quantAfterFirst?.totalAccreditedOutcomes).toBe(1);
      expect(marketAfterFirst?.accuracyLosses).toBe(1);
      expect(marketAfterFirst?.totalAccreditedOutcomes).toBe(1);

      const second = await gradeAndRecordFinalGames(cfg, games, "2026-10-15", m.fetchFn);
      expect(second).toHaveLength(1);
      expect(analystLedger.export()).toEqual(ledgerAfterFirst);
      expect(analystLedger.getRecord("duelodds", "Quant Proposer")?.wins).toBe(1);
      expect(analystLedger.getRecord("duelodds", "Market Proposer")?.losses).toBe(1);
      expect(globalSpecialistProfiler.getProfile("Quant Proposer", "duelodds")).toEqual(quantAfterFirst);
      expect(globalSpecialistProfiler.getProfile("Market Proposer", "duelodds")).toEqual(marketAfterFirst);
    });

    it("L70: a corrected score updates seat counts and ledger entries in place", async () => {
      analystLedger.clear();
      globalSpecialistProfiler.reset();
      const eventId = "nhl-l70-corrected";
      const workflowId = `wf-hotfix-${eventId}`;
      const m = judgmentsFetch([
        judgment(eventId, 0.7, {
          model_snapshot: {
            seat_picks: { "Quant Proposer": "home", "Market Proposer": "away" },
          },
        }),
      ]);

      await gradeAndRecordFinalGames(cfg, [finalGame(eventId, 4, 2)], "2026-10-15", m.fetchFn);
      expect(analystLedger.getRecord("duelodds", "Quant Proposer")?.wins).toBe(1);
      expect(analystLedger.getRecord("duelodds", "Market Proposer")?.losses).toBe(1);

      const settled = await gradeAndRecordFinalGames(cfg, [finalGame(eventId, 1, 3)], "2026-10-15", m.fetchFn);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.outcome).toBe("loss");
      expect(analystLedger.getRecord("duelodds", "Quant Proposer")).toMatchObject({
        wins: 0,
        losses: 1,
        pushes: 0,
      });
      expect(analystLedger.getRecord("duelodds", "Market Proposer")).toMatchObject({
        wins: 1,
        losses: 0,
        pushes: 0,
      });
      expect(globalSpecialistProfiler.getProfile("Quant Proposer", "duelodds")).toMatchObject({
        accuracyWins: 0,
        accuracyLosses: 1,
        accuracyPushes: 0,
        totalAccreditedOutcomes: 1,
        accuracyScore: 0,
      });
      expect(globalSpecialistProfiler.getProfile("Market Proposer", "duelodds")).toMatchObject({
        accuracyWins: 1,
        accuracyLosses: 0,
        accuracyPushes: 0,
        totalAccreditedOutcomes: 1,
        accuracyScore: 1,
      });
      const observations = observationsForApp("duelodds").filter((row) => row.workflowId === workflowId);
      expect(observations).toHaveLength(1);
      expect(observations[0]?.outcome).toBe(0);
      expect(m.patches).toHaveLength(2);
      expect(m.patches[1].body.result).toMatchObject({
        home_score: 1,
        away_score: 3,
        home_win: false,
        outcome: "loss",
      });
    });

    it("SWARM_FINAL_GRADE_READ_ONLY=1 records learning outcomes but does not PATCH game_judgments", async () => {
      vi.stubEnv("SWARM_FINAL_GRADE_READ_ONLY", "1");
      try {
        const m = judgmentsFetch([judgment("nhl-401892511", 0.7)]);
        const settled = await gradeAndRecordFinalGames(
          cfg,
          [finalGame("nhl-401892511", 4, 2)],
          "2026-10-15",
          m.fetchFn,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]?.outcome).toBe("win");
        expect(m.patches).toHaveLength(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
