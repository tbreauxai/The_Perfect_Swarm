import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";
import { clearRunDebugRecords, getRunDebugRecord } from "./runDebugRecord.ts";

const HEADER = "id|event|pick|mkt|line|odds|fairP|modelP|ev";
const ROWS = Array.from({ length: 20 }, (_, k) => {
  const id = `R${k + 1}`;
  return `${id}|Team${k} @ Team${k + 100} 10-16 19:${String(k % 60).padStart(2, "0")}|Team${k}|ml|-|-110|0.512|0.530|1.${k % 6}`;
});
const DATA = ["Board legend: id=row id, mkt=market, fairP=no-vig probability", HEADER, ...ROWS].join("\n");
const SLATE_DATA = "event_id=evt-ci | sport=basketball_nba | Team3 @ Team103 | commence=2026-11-06T23:30:00.000Z | rows=R3:ML Team3(-110) price=fair,R7:SPR Team3 -3.5(-110) price=fair";

const GOOD_CARD = {
  seat: "whatever",
  picks: [{ row: "R3", note: "price moved 12c" }, { row: "R7" }],
  parlay: { rows: ["R3", "R7"], targetFit: "in" },
  edge: 2.5,
  key_risk: "Bullpen usage last 3 days",
  confidence: 0.6,
  status: "ok",
};

const MANAGER = {
  id: "manager",
  role: "Manager Node",
  provider: "ci-manager-mock",
  apiKey: "k",
  model: "m",
};
const GOOD = {
  id: "good",
  role: "Line Analyst",
  provider: "ci-good-mock",
  apiKey: "k",
  model: "m",
};
const BAD = {
  id: "bad",
  role: "Rambling Analyst",
  provider: "ci-bad-mock",
  apiKey: "k",
  model: "m",
};
const CRITIC = {
  id: "critic",
  role: "Scorecard Critic",
  provider: "ci-critic-mock",
  apiKey: "k",
  model: "m",
};

const managerOutput = {
  ui_title: "2-Leg Parlay",
  summary: "Legs R3 + R7.",
  picks: [{ row: "R3" }, { row: "R7" }],
  wageringPass: false,
  pass: false,
  criticApproved: true,
  scorecards: [
    { seat: "good", verdict: "approve", notes: "parsed seat scorecard" },
    { seat: "bad", verdict: "propose", notes: "manager fabricated bad seat" },
    { seat: "Risk Critic", verdict: "approve", notes: "manager fabricated critic approval" },
  ],
};

const baseSettings = (providerOverrides: Record<string, any>, deep: boolean) => ({
  appId: `ci-${deep ? "deep" : "basic"}-${Date.now()}-${Math.random()}`,
  agents: [MANAGER, GOOD, BAD],
  ...(deep ? { critic: CRITIC } : {}),
  disableFallback: true,
});

describe("critic integrity engine integration", () => {
  beforeEach(() => {
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    clearRunDebugRecords();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
    clearRunDebugRecords();
  });

  function registerCommon(providers: Record<string, (options?: any) => Promise<string>>) {
    for (const [providerName, call] of Object.entries(providers)) {
      ProviderRegistry.register({ providerName, call } as any);
    }
  }

  it("fails closed as NO PLAY partial with criticStatus unavailable when Risk Critic fails, and post-filters fabricated scorecards", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-critic-mock": async () => {
        throw new Error("Mock API Error (400): critic unavailable");
      },
      "ci-manager-mock": async () => JSON.stringify(managerOutput),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: baseSettings({}, true),
    } as any);

    expect(result.status).toBe("partial");
    expect(result.partial).toBe(true);
    expect(result.degraded).toContain("critic");
    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.criticApproved).toBe(false);
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.status).toBe("no_play");
    expect(result.finalAnalysis.criticStatus).toBe("unavailable");
    expect(String(result.finalAnalysis.ui_title)).toMatch(/NO PLAY/i);
    expect(String(result.finalAnalysis.reason)).toMatch(/Risk Critic (?:is unavailable|failed|degraded)|unavailable/i);
    expect(String(result.finalAnalysis.summary)).toMatch(/NO PLAY/i);
    expect(result.finalAnalysis.verdict_v1).toBeTruthy();
    expect(result.finalAnalysis.verdict_v1.picks).toEqual([]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(false);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(true);
    expect(result.finalAnalysis.finalOutcome).toBe("critic_unavailable");
    expect(result.finalAnalysis.verdictBuiltWithoutCritic).toBe(true);
    expect(Array.isArray(result.finalAnalysis.reasons)).toBe(true);
    const outageReasons = (result.finalAnalysis.reasons || []).join(" | ");
    expect(outageReasons).toContain("ci-critic-mock");
    expect(outageReasons).toMatch(/critic unavailable|Mock API Error/i);
    expect(result.finalAnalysis.verdict_v1.outcome).toBe("critic_unavailable");
    expect(result.finalAnalysis.verdict_v1.reasons).toEqual(result.finalAnalysis.reasons);

    const seats = (result.finalAnalysis.scorecards || []).map((sc: any) => String(sc.seat || sc.role || ""));
    expect(seats).toContain("good");
    expect(seats).not.toContain("bad");
    expect(seats.some((s: string) => /critic/i.test(s))).toBe(false);
  });

  it("reports critic_unavailable with provider and daily_cap_reached when the quota cap is hit before the run", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    vi.stubEnv("SWARM_RUN_DEBUG", "1");
    let openrouterCalls = 0;
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-manager-mock": async () => JSON.stringify(managerOutput),
      openrouter: async () => {
        openrouterCalls += 1;
        throw new Error("capped provider must be skipped before a call");
      },
    });
    globalProviderLimiter.openProviderCooldown(
      "openrouter",
      60_000,
      "daily_cap_reached (test quota cap before run)"
    );

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: {
        ...baseSettings({}, true),
        critic: {
          id: "critic",
          role: "Scorecard Critic",
          provider: "openrouter",
          model: "nvidia/nemotron-3.5-lightning:free",
          apiKey: "k",
        },
        disableFallback: true,
      },
    } as any);

    expect(openrouterCalls).toBe(0);
    expect(result.finalAnalysis.finalOutcome).toBe("critic_unavailable");
    expect(result.finalAnalysis.criticStatus).toBe("unavailable");
    expect(result.finalAnalysis.verdictBuiltWithoutCritic).toBe(true);
    const reasons = (result.finalAnalysis.reasons || []).join(" | ");
    expect(reasons).toContain("openrouter");
    expect(reasons).toContain("daily_cap_reached");
    expect(result.finalAnalysis.verdict_v1.outcome).toBe("critic_unavailable");
    expect(result.finalAnalysis.verdict_v1.reasons.join(" | ")).toContain("daily_cap_reached");

    const rec = getRunDebugRecord(result.workflowId);
    expect(rec?.finalOutcome).toBe("critic_unavailable");
    expect(rec?.criticStatus).toBe("unavailable");
    expect(rec?.criticUnavailable).toBe(true);
    expect(rec?.verdictBuiltWithoutCritic).toBe(true);
    expect((rec?.reasons || []).join(" | ")).toContain("daily_cap_reached");
  });

  it("fails closed as NO PLAY when a structured Risk Critic returns blanket status no_play and picks []", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-critic-mock": async () =>
        JSON.stringify({
          seat: "critic",
          picks: [],
          edge: 0,
          key_risk: "R3 line moved; R7 risk elevated",
          confidence: 0.25,
          status: "no_play",
          row_risks: [],
        }),
      "ci-manager-mock": async () => JSON.stringify(managerOutput),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: baseSettings({}, true),
    } as any);

    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.criticApproved).toBe(false);
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.status).toBe("no_play");
    expect(result.finalAnalysis.criticBlanketVeto).toBe(true);
    expect(result.finalAnalysis.finalOutcome).toBe("critic_veto");
    expect(result.finalAnalysis.criticUnavailable).not.toBe(true);
    expect(result.finalAnalysis.verdictBuiltWithoutCritic).not.toBe(true);
    expect(result.finalAnalysis.verdict_v1.outcome).toBe("critic_veto");
    expect(Array.isArray(result.finalAnalysis.reasons)).toBe(true);
    expect(result.finalAnalysis.reasons.length).toBeGreaterThan(0);
    expect(String(result.finalAnalysis.ui_title)).toMatch(/NO PLAY/i);
    expect(String(result.finalAnalysis.reason)).toMatch(/blanket|NO PLAY/i);
    expect(result.finalAnalysis.downgradedToSingle).toBeUndefined();
    expect(result.finalAnalysis.verdict_v1).toBeTruthy();
    expect(result.finalAnalysis.verdict_v1.picks).toEqual([]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(false);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(true);

    const seats = (result.finalAnalysis.scorecards || []).map((sc: any) => String(sc.seat || sc.role || ""));
    expect(seats).toContain("good");
    expect(seats).not.toContain("bad");
    const criticCard = (result.finalAnalysis.scorecards || []).find((sc: any) =>
      /critic/i.test(String(sc.seat || sc.role || ""))
    );
    expect(criticCard?.criticApproved).not.toBe(true);
  });

  it("completes a normal scorecard run with deep analysis when the Risk Critic approves", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-critic-mock": async () =>
        JSON.stringify({
          ...GOOD_CARD,
          seat: "critic",
          edge: 1.5,
          key_risk: "late injury report",
          status: "ok",
          row_risks: [
            { row: "R3", key_risk: "late injury report" },
            { row: "R7", key_risk: "line movement" },
          ],
        }),
      "ci-manager-mock": async () => JSON.stringify(managerOutput),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the DuelOdds board",
      data: SLATE_DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: { ...baseSettings({}, true), appId: "duelodds" },
    } as any);

    expect(result.status).toBe("complete");
    expect(result.partial).toBe(false);
    expect(result.finalAnalysis.picks?.length).toBe(2);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.ui_title).toBe("2-Leg Parlay");
    expect(result.finalAnalysis.verdict_v1).toBeTruthy();
    expect(result.finalAnalysis.verdict_v1.picks).toHaveLength(2);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(true);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(false);

    const seats = (result.finalAnalysis.scorecards || []).map((sc: any) => String(sc.seat || sc.role || ""));
    expect(seats).toContain("good");
    expect(seats).not.toContain("bad");
    expect(seats.some((s: string) => /critic/i.test(s))).toBe(true);
  });

  it("lets a later ok critic scorecard supersede an early unstructured critic veto (no NO PLAY, no degraded critic)", async () => {
    const managerPrompts: string[] = [];
    const earlyCriticPrompts: string[] = [];
    const stage2CriticPrompts: string[] = [];
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-critic-mock": async (o: any) => {
        const prompt = String(o?.prompt || "");
        if (prompt.includes("Audit the analysts' picks against these rows")) {
          stage2CriticPrompts.push(prompt);
          return JSON.stringify({
            ...GOOD_CARD,
            seat: "critic",
            edge: 1.5,
            key_risk: "late injury report",
            status: "ok",
            row_risks: [
              { row: "R3", key_risk: "late injury report" },
              { row: "R7", key_risk: "line movement" },
            ],
          });
        }
        earlyCriticPrompts.push(prompt);
        return "Vetoed leg 1: the home side is too risky. NO BET.";
      },
      "ci-manager-mock": async (o: any) => {
        managerPrompts.push(String(o?.prompt || ""));
        return JSON.stringify(managerOutput);
      },
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the DuelOdds board",
      data: SLATE_DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: { ...baseSettings({}, false), appId: "duelodds", agents: [MANAGER, GOOD, CRITIC] },
    } as any);

    expect(earlyCriticPrompts.length).toBeGreaterThanOrEqual(2);
    expect(stage2CriticPrompts.length).toBe(1);
    expect(stage2CriticPrompts[0]).not.toContain("Vetoed leg 1");
    expect(managerPrompts[0]).not.toContain("Vetoed leg 1");
    expect(managerPrompts[0]).toContain("late injury report");

    expect(result.status).toBe("complete");
    expect(result.partial).toBe(false);
    expect(result.degraded).not.toContain("critic");
    expect(result.finalAnalysis.picks?.length).toBe(2);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.criticStatus).toBeUndefined();
    expect(result.finalAnalysis.criticUnavailable).not.toBe(true);
    expect(String(result.finalAnalysis.ui_title)).not.toMatch(/NO PLAY/i);
    expect(
      (result.events || []).some((e: any) => e.action === "Critic Unavailable — Fail Closed (NO PLAY)")
    ).toBe(false);
    expect(result.blackboard.critic.status).toBe("ok");
    expect(result.blackboard.degraded).not.toContain("critic");
    expect(
      (result.blackboard.scorecards || []).some((sc: any) =>
        /critic/i.test(String(sc.seat || sc.role || ""))
      )
    ).toBe(false);
  });

  it("keeps fail-closed NO PLAY when the stage-2 critic scorecard is also invalid after an early unstructured veto", async () => {
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-critic-mock": async () => "Vetoed leg 1: the home side is too risky. NO BET.",
      "ci-manager-mock": async () => JSON.stringify(managerOutput),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the DuelOdds board",
      data: SLATE_DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: { ...baseSettings({}, false), appId: "duelodds", agents: [MANAGER, GOOD, CRITIC] },
    } as any);

    expect(result.status).toBe("partial");
    expect(result.partial).toBe(true);
    expect(result.degraded).toContain("critic");
    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.criticApproved).toBe(false);
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.status).toBe("no_play");
    expect(String(result.finalAnalysis.ui_title)).toMatch(/NO PLAY/i);
    expect(
      (result.events || []).some((e: any) => e.action === "Critic Unavailable — Fail Closed (NO PLAY)")
    ).toBe(true);
  });

  it("keeps a good run but removes manager-generated scorecards for seats that produced no parsed output", async () => {
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-manager-mock": async () =>
        JSON.stringify({
          ui_title: "Parlay",
          summary: "Legs R3 + R7.",
          components: [],
          criticApproved: true,
          scorecards: managerOutput.scorecards,
        }),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: false,
      scorecardMode: true,
      settings: baseSettings({}, false),
    } as any);

    expect(result.status).toBe("complete");
    expect(result.finalAnalysis.ui_title).toBe("Parlay");
    const seats = (result.finalAnalysis.scorecards || []).map((sc: any) => String(sc.seat || sc.role || ""));
    expect(seats).toContain("good");
    expect(seats).not.toContain("bad");
    expect(seats.some((s: string) => /critic/i.test(s))).toBe(false);
    const badCard = (result.finalAnalysis.scorecards || []).find((sc: any) => String(sc.seat || "") === "bad");
    expect(badCard).toBeUndefined();
  });

  it("L44: recovers critic-approved cited specialist legs when the manager returns null-shell JSON (Cloudflare malformed repair)", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-critic-mock": async () =>
        JSON.stringify({
          ...GOOD_CARD,
          seat: "critic",
          edge: 1.5,
          key_risk: "late injury report",
          status: "ok",
          row_risks: [{ row: "R3", key_risk: "late injury report" }],
        }),
      "ci-manager-mock": async () =>
        JSON.stringify({ _repaired: true, ui_title: null, summary: null, picks: null }),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: baseSettings({}, true),
    } as any);

    expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(["R3", "R7"]);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.pass).toBe(false);
    expect(result.finalAnalysis.status).not.toBe("no_play");
    expect(result.finalAnalysis.verdict_v1).toBeTruthy();
    expect(result.finalAnalysis.verdict_v1.picks.map((p: any) => p.row)).toEqual(["R3", "R7"]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(true);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(false);
  });

  it("L55/L56: rejects an empty-pick manager pass with a critic-ok scorecard, recovers approved legs, and drops the stale foreign R97 side-mismatch veto", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    const data = [
      "event_id=mens-college-basketball-401922236 | sport=basketball_ncaab | UNC Asheville Bulldogs @ Queens University Royals | rows=R96:SPR QUR -6.5(-110),R97:SPR UAB +6.5(-110),R98:ML QUR(-250),R99:ML UAB(+200)",
      "event_id=nba-401910121 | sport=basketball_nba | Cleveland Cavaliers @ Orlando Magic | rows=R8:SPR ORL -3.5(-110),R9:SPR CLE +3.5(-110),R10:ML ORL(-150),R11:ML CLE(+130),R12:TOT O 210.5(-110),R13:TOT U 210.5(-110)",
      "event_id=nba-401910120 | sport=basketball_nba | Golden State Warriors @ Indiana Pacers | rows=R20:SPR IND -4.5(-110),R21:SPR GSW +4.5(-110),R22:ML IND(-180),R23:ML GSW(+155),R24:TOT O 225.5(-110),R25:TOT U 225.5(-110)"
    ].join("\n");
    const a1Card = { seat: "a1", picks: [{ row: "R11", note: "value" }, { row: "R24", note: "value" }], parlay: { rows: ["R11", "R24"], targetFit: "in" }, edge: 2.5, key_risk: "risk", confidence: 0.6, status: "ok" };
    const a2Card = { seat: "a2", picks: [{ row: "R97", note: "UNC Asheville Bulldogs +7.5 looks good" }], edge: 1.5, key_risk: "risk", confidence: 0.55, status: "ok" };
    const criticOkCard = { seat: "critic", picks: [{ row: "R11", note: "clean" }, { row: "R24", note: "clean" }], edge: 1.5, key_risk: "late news", confidence: 0.6, status: "ok", row_risks: [{ row: "R11", key_risk: "late news" }, { row: "R24", key_risk: "line move" }] };
    const A1 = { id: "a1", role: "Quant Proposer", provider: "ci-l55-a1", apiKey: "k", model: "m" };
    const A2 = { id: "a2", role: "Market Proposer", provider: "ci-l55-a2", apiKey: "k", model: "m" };
    const LIVE_CRITIC = { id: "critic", role: "Risk Critic", provider: "ci-l55-critic", apiKey: "k", model: "m" };
    registerCommon({
      "ci-l55-a1": async () => JSON.stringify(a1Card),
      "ci-l55-a2": async () => JSON.stringify(a2Card),
      "ci-l55-critic": async () => JSON.stringify(criticOkCard),
      "ci-l55-manager": async () => JSON.stringify({
        ui_title: "Pass",
        summary: "Pass: no qualified wagers on this slate; no bets recommended.",
        analysis: "Pass: no qualified wagers on this slate; no bets recommended.",
        picks: [],
        wageringPass: true,
        pass: true,
        criticApproved: false
      }),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: { appId: "ci-l55-l56", agents: [A1, A2, LIVE_CRITIC, { ...MANAGER, provider: "ci-l55-manager" }], disableFallback: true },
    } as any);

    expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(["R11", "R24"]);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.pass).toBe(false);
    expect(result.finalAnalysis.status).not.toBe("no_play");
    expect(result.finalAnalysis.managerSynthesisRecovered).toBe(true);
    expect(result.finalAnalysis.verdict_v1.picks.map((p: any) => p.row)).toEqual(["R11", "R24"]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(true);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(false);
    expect(result.finalAnalysis.verdict_v1.vetoedLegs).toEqual([]);
    expect((result.events || []).some((e: any) => e.action === "Manager Synthesis Recovered from Specialist Picks")).toBe(true);
  });

  it("L55: keeps a legitimate manager NO PLAY pass valid when the critic scorecard has no approved picks", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    registerCommon({
      "ci-good-mock": async () => JSON.stringify(GOOD_CARD),
      "ci-bad-mock": async () => JSON.stringify({ thoughts: "rambling with no schema ".repeat(40) }),
      "ci-critic-mock": async () =>
        JSON.stringify({
          seat: "critic",
          picks: [],
          edge: 0,
          key_risk: "no approved plays",
          confidence: 0.25,
          status: "no_play",
          row_risks: [],
        }),
      "ci-manager-mock": async () =>
        JSON.stringify({
          ui_title: "Pass",
          summary: "Pass: no qualified wagers on this slate; no bets recommended.",
          analysis: "Pass: no qualified wagers on this slate; no bets recommended.",
          picks: [],
          wageringPass: true,
          pass: true,
          criticApproved: false
        }),
    });

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: SLATE_DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: baseSettings({}, true),
    } as any);

    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.criticApproved).toBe(false);
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.status).toBe("no_play");
    expect(result.finalAnalysis.managerSynthesisRecovered).not.toBe(true);
    expect((result.events || []).some((e: any) => e.action === "Manager Synthesis Recovered from Specialist Picks")).toBe(false);
  });

  const L61_DATA = [
    "event_id=nba-401910121 | sport=basketball_nba | Cleveland Cavaliers @ Orlando Magic | rows=R8:SPR ORL -3.5(-110),R9:SPR CLE +3.5(-110),R10:ML ORL(-150),R11:ML CLE(+130),R12:TOT O 210.5(-110),R13:TOT U 210.5(-110)",
    "event_id=nba-401910120 | sport=basketball_nba | Golden State Warriors @ Indiana Pacers | rows=R20:SPR IND -4.5(-110),R21:SPR GSW +4.5(-110),R22:ML IND(-180),R23:ML GSW(+155),R24:TOT O 225.5(-110),R25:TOT U 225.5(-110)"
  ].join("\n");
  const L61_A1 = { id: "a1", role: "Quant Proposer", provider: "ci-l61-a1", apiKey: "k", model: "m" };
  const L61_A2 = { id: "a2", role: "Market Proposer", provider: "ci-l61-a2", apiKey: "k", model: "m" };
  const L61_CRITIC = { id: "critic", role: "Risk Critic", provider: "ci-l61-critic", apiKey: "k", model: "m" };
  const l61AnalystCard = {
    seat: "a1",
    picks: [{ row: "R11", note: "value" }, { row: "R24", note: "value" }],
    parlay: { rows: ["R11", "R24"], targetFit: "in" },
    edge: 2.5,
    key_risk: "risk",
    confidence: 0.6,
    status: "ok"
  };
  const l61ManagerOutput = {
    ui_title: "2-Leg Parlay",
    summary: "Legs R11 + R24.",
    analysis: "Legs R11 + R24.",
    picks: [{ row: "R11" }, { row: "R24" }],
    wageringPass: false,
    pass: false,
    criticApproved: true
  };

  async function runL61(criticPicks: string[]) {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    registerCommon({
      "ci-l61-a1": async () => JSON.stringify(l61AnalystCard),
      "ci-l61-a2": async () => JSON.stringify({ ...l61AnalystCard, seat: "a2" }),
      "ci-l61-critic": async () =>
        JSON.stringify({
          seat: "critic",
          picks: criticPicks.map((row) => ({ row, note: "clean" })),
          edge: 1.5,
          key_risk: "late injury report",
          confidence: 0.6,
          status: "ok",
          row_risks: criticPicks.map((row) => ({ row, key_risk: "late injury report" }))
        }),
      "ci-l61-manager": async () => JSON.stringify(l61ManagerOutput)
    });
    return executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: L61_DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: {
        appId: `ci-l61-${Date.now()}-${Math.random()}`,
        agents: [L61_A1, L61_A2, L61_CRITIC, { ...MANAGER, provider: "ci-l61-manager" }],
        disableFallback: true
      }
    } as any);
  }

  it("L61: drops manager picks outside the critic scorecard picks (critic R11, manager R11+R24)", async () => {
    const result: any = await runL61(["R11"]);
    expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(["R11"]);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.pass).toBe(false);
    expect(result.finalAnalysis.verdict_v1.picks.map((p: any) => p.row)).toEqual(["R11"]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(true);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(false);
  });

  it("L61: allows both manager picks when the critic scorecard picked R11 and R24", async () => {
    const result: any = await runL61(["R11", "R24"]);
    expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(["R11", "R24"]);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.pass).toBe(false);
    expect(result.finalAnalysis.verdict_v1.picks.map((p: any) => p.row)).toEqual(["R11", "R24"]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(true);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(false);
  });

  it("L87: fails closed with the analyst cause, not critic degradation, when both analysts fail and the critic is ok", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    const L87_A1 = { id: "a1", role: "Quant Proposer", provider: "ci-l87-a1", apiKey: "k", model: "m" };
    const L87_A2 = { id: "a2", role: "Market Proposer", provider: "ci-l87-a2", apiKey: "k", model: "m" };
    const L87_CRITIC = { id: "critic", role: "Risk Critic", provider: "ci-l87-critic", apiKey: "k", model: "m" };
    const criticOk = {
      seat: "critic",
      role: "Risk Critic",
      picks: [{ row: "R3", note: "clean" }],
      parlay: { rows: ["R3"], targetFit: "in" },
      edge: 1.5,
      key_risk: "late injury report",
      confidence: 0.6,
      status: "ok",
      row_risks: [{ row: "R3", key_risk: "late injury report" }]
    };
    const pagingError = "Full-slate paging required but no valid page plan fit provider budget; refusing truncated single-prompt fallback.";
    registerCommon({
      "ci-l87-a1": async () => {
        throw new Error(pagingError);
      },
      "ci-l87-a2": async () => {
        throw new Error(pagingError);
      },
      "ci-l87-critic": async () => JSON.stringify(criticOk),
      "ci-l87-manager": async () => JSON.stringify(managerOutput)
    });

    const result: any = await executeSwarmWorkflow({
      task: "Analyze the full 37-game slate",
      data: SLATE_DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: {
        appId: `ci-l87-${Date.now()}-${Math.random()}`,
        agents: [L87_A1, L87_A2, L87_CRITIC, { ...MANAGER, provider: "ci-l87-manager" }],
        disableFallback: true
      }
    } as any);

    expect(result.status).toBe("partial");
    expect(result.partial).toBe(true);
    expect(result.degraded).toEqual(expect.arrayContaining(["a1", "a2"]));
    expect(result.degraded).not.toContain("critic");
    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.status).toBe("no_play");
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.criticApproved).toBe(false);
    expect(String(result.finalAnalysis.ui_title)).toMatch(/NO PLAY/i);
    const reason = String(result.finalAnalysis.reason);
    expect(reason).toMatch(/Analyst seats failed \(a1, a2\)/);
    expect(reason).toMatch(/Full-slate paging required/);
    expect(reason).not.toMatch(/Risk Critic failed or is degraded/);
    expect(result.finalAnalysis.criticUnavailable).not.toBe(true);
    expect(result.finalAnalysis.criticStatus).toBeUndefined();
    expect(result.finalAnalysis.analystUnavailable).toBe(true);
    expect(result.finalAnalysis.failedAnalystSeats).toEqual(expect.arrayContaining(["a1", "a2"]));
    expect(result.finalAnalysis.verdict_v1).toBeTruthy();
    expect(result.finalAnalysis.verdict_v1.picks).toEqual([]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(false);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(true);

    const events = result.events || [];
    expect(
      events.some(
        (e: any) =>
          e.action === "Analyst Failure — Fail Closed (NO PLAY)" &&
          /Analyst seats failed/.test(String(e.prompt || ""))
      )
    ).toBe(true);
    expect(
      events.some((e: any) =>
        /Risk Critic failed or is degraded/.test(`${e.prompt || ""} ${e.output ? JSON.stringify(e.output) : ""}`)
      )
    ).toBe(false);
    expect(events.some((e: any) => e.action === "Critic Unavailable — Fail Closed (NO PLAY)")).toBe(false);
  });
});
