import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";

const DATA = [
  "event_id=nba-401910121 | sport=basketball_nba | Cleveland Cavaliers @ Orlando Magic | rows=R8:SPR ORL -3.5(-110),R9:SPR CLE +3.5(-110),R10:ML ORL(-150),R11:ML CLE(+130),R12:TOT O 210.5(-110),R13:TOT U 210.5(-110)",
  "event_id=nba-401910120 | sport=basketball_nba | Golden State Warriors @ Indiana Pacers | rows=R20:SPR IND -4.5(-110),R21:SPR GSW +4.5(-110),R22:ML IND(-180),R23:ML GSW(+155),R24:TOT O 225.5(-110),R25:TOT U 225.5(-110)",
].join("\n");

const MANAGER = {
  id: "manager",
  role: "Manager Node",
  provider: "l91-manager-mock",
  apiKey: "k",
  model: "m",
};
const A1 = {
  id: "a1",
  role: "Quant Proposer",
  provider: "l91-a1-mock",
  apiKey: "k",
  model: "m",
};
const A2 = {
  id: "a2",
  role: "Market Proposer",
  provider: "l91-a2-mock",
  apiKey: "k",
  model: "m",
};
const CRITIC = {
  id: "critic",
  role: "Risk Critic",
  provider: "l91-critic-mock",
  apiKey: "k",
  model: "m",
};

const PASS_CARD = {
  seat: "a1",
  picks: [],
  parlay: { rows: [], targetFit: "none" as const },
  edge: 0,
  key_risk: "No qualified edge.",
  confidence: 0.4,
  status: "no_play" as const,
};

const PROPOSE_CARD = {
  seat: "a1",
  picks: [
    { row: "R11", note: "value" },
    { row: "R24", note: "value" },
  ],
  parlay: { rows: ["R11", "R24"], targetFit: "in" as const },
  edge: 2.5,
  key_risk: "late injury report",
  confidence: 0.6,
  status: "ok" as const,
};

const CRITIC_APPROVE = {
  seat: "critic",
  picks: [
    { row: "R11", note: "clean" },
    { row: "R24", note: "clean" },
  ],
  parlay: { rows: ["R11", "R24"], targetFit: "in" as const },
  edge: 1.5,
  key_risk: "late injury report",
  confidence: 0.6,
  status: "ok" as const,
  row_risks: [
    { row: "R11", key_risk: "late injury report" },
    { row: "R24", key_risk: "line movement" },
  ],
};

const CRITIC_NO_PLAY = {
  seat: "critic",
  picks: [],
  parlay: { rows: [], targetFit: "none" as const },
  edge: 0,
  key_risk: "no approved plays",
  confidence: 0.25,
  status: "no_play" as const,
  row_risks: [],
};

const MANAGER_PROPOSE = {
  ui_title: "2-Leg Parlay",
  summary: "Legs R11 + R24.",
  analysis: "Legs R11 + R24.",
  picks: [{ row: "R11" }, { row: "R24" }],
  wageringPass: false,
  pass: false,
  criticApproved: true,
};

const MANAGER_PASS = {
  ui_title: "Pass",
  summary: "Pass: no qualified wagers on this slate.",
  analysis: "Pass: no qualified wagers on this slate.",
  picks: [],
  wageringPass: true,
  pass: true,
  criticApproved: false,
};

let calls: { a1: number; a2: number; critic: number; manager: number };
let a1Card: any;
let a2Card: any;
let criticCard: any;
let managerCard: any;

describe("L91 guarded zero-pick short-circuit", () => {
  beforeEach(() => {
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");

    calls = { a1: 0, a2: 0, critic: 0, manager: 0 };
    a1Card = { ...PASS_CARD, seat: "a1" };
    a2Card = { ...PASS_CARD, seat: "a2" };
    criticCard = CRITIC_NO_PLAY;
    managerCard = MANAGER_PASS;

    ProviderRegistry.register({
      providerName: "l91-a1-mock",
      async call() {
        calls.a1 += 1;
        return JSON.stringify(a1Card);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l91-a2-mock",
      async call() {
        calls.a2 += 1;
        return JSON.stringify(a2Card);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l91-critic-mock",
      async call() {
        calls.critic += 1;
        return JSON.stringify(criticCard);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l91-manager-mock",
      async call() {
        calls.manager += 1;
        return JSON.stringify(managerCard);
      },
    } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
  });

  async function runWorkflow(tag: string, agents: any[] = [MANAGER, A1, A2]) {
    const criticInRoster = agents.includes(CRITIC);
    return executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: {
        appId: `l91-${tag}-${Date.now()}-${Math.random()}`,
        agents,
        ...(criticInRoster ? {} : { critic: CRITIC }),
        disableFallback: true,
      },
    } as any);
  }

  it("skips Critic and Manager when a1 and a2 both return zero picks with verdict_v1 active", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");

    const result: any = await runWorkflow("both-picks");

    expect(calls.a1).toBeGreaterThanOrEqual(1);
    expect(calls.a2).toBeGreaterThanOrEqual(1);
    expect(calls.critic).toBe(0);
    expect(calls.manager).toBe(0);
    expect(result.status).toBe("complete");
    expect(result.partial).toBe(false);
    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.status).toBe("no_play");
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.criticApproved).toBe(false);
    expect(result.finalAnalysis.verdict_v1).toEqual({
      picks: [],
      vetoedLegs: [],
      criticApproved: false,
      wageringPass: true,
      contractVersion: 1,
    });
    expect(result.finalAnalysis.passResult).toMatchObject({
      allSpecialistsPassed: true,
      specialistPasses: 2,
      specialistProposals: 0,
    });
    expect(
      (result.events || []).some(
        (e: any) => e.action === "Zero-Pick Short-Circuit — Critic and Manager Skipped"
      )
    ).toBe(true);
  });

  it("skips a Critic seat that is part of the analyst agent roster when both a1 and a2 return zero picks", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");

    const result: any = await runWorkflow("critic-in-roster", [MANAGER, A1, A2, CRITIC]);

    expect(calls.a1).toBeGreaterThanOrEqual(1);
    expect(calls.a2).toBeGreaterThanOrEqual(1);
    expect(calls.critic).toBe(0);
    expect(calls.manager).toBe(0);
    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.verdict_v1).toEqual({
      picks: [],
      vetoedLegs: [],
      criticApproved: false,
      wageringPass: true,
      contractVersion: 1,
    });
  });

  it("still runs Critic and Manager when one analyst returns picks with verdict_v1 active", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    a1Card = { ...PROPOSE_CARD, seat: "a1" };
    a2Card = { ...PASS_CARD, seat: "a2" };
    criticCard = CRITIC_APPROVE;
    managerCard = MANAGER_PROPOSE;

    const result: any = await runWorkflow("one-has-picks");

    expect(calls.a1).toBeGreaterThanOrEqual(1);
    expect(calls.a2).toBeGreaterThanOrEqual(1);
    expect(calls.critic).toBeGreaterThanOrEqual(1);
    expect(calls.manager).toBeGreaterThanOrEqual(1);
    expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(["R11", "R24"]);
    expect(result.finalAnalysis.criticApproved).toBe(true);
    expect(result.finalAnalysis.wageringPass).toBe(false);
    expect(result.finalAnalysis.verdict_v1.picks.map((p: any) => p.row)).toEqual(["R11", "R24"]);
    expect(result.finalAnalysis.verdict_v1.criticApproved).toBe(true);
    expect(result.finalAnalysis.verdict_v1.wageringPass).toBe(false);
  });

  it("skips the critic when both analysts return zero picks even when verdict_v1 is off", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "");

    const result: any = await runWorkflow("verdict-off");

    expect(calls.a1).toBeGreaterThanOrEqual(1);
    expect(calls.a2).toBeGreaterThanOrEqual(1);
    expect(calls.critic).toBe(0);
    expect(calls.manager).toBeGreaterThanOrEqual(1);
    expect(result.finalAnalysis.picks).toEqual([]);
    expect(result.finalAnalysis.wageringPass).toBe(true);
    expect(result.finalAnalysis.pass).toBe(true);
    expect(result.finalAnalysis.verdict_v1).toBeUndefined();
    expect(result.finalAnalysis.criticBlanketVeto).not.toBe(true);
    expect(
      (result.events || []).some(
        (e: any) => /blanket critic veto/i.test(String(e.action || ''))
      )
    ).toBe(false);
    expect(
      (result.events || []).some(
        (e: any) => e.action === "Zero-Pick Short-Circuit — Critic and Manager Skipped"
      )
    ).toBe(false);
  });
});
