import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";

const HEADER = "id|event|pick|mkt|line|odds|fairP|modelP|ev";
const ROWS = Array.from({ length: 12 }, (_, k) => {
  const id = `R${k + 1}`;
  return `${id}|Team${k} @ Team${k + 100} 10-16 19:${String(k % 60).padStart(2, "0")}|Team${k}|ml|-|-110|0.512|0.530|1.${k % 6}`;
});
const DATA = [
  "Board legend: id=row id, mkt=market, fairP=no-vig probability",
  HEADER,
  ...ROWS,
].join("\n");

const MANAGER = {
  id: "manager",
  role: "Manager Node",
  provider: "l30-manager-mock",
  apiKey: "k",
  model: "m",
};
const A1 = {
  id: "a1",
  role: "Quant Proposer",
  provider: "l30-a1-mock",
  apiKey: "k",
  model: "m",
};
const A2 = {
  id: "a2",
  role: "Market Proposer",
  provider: "l30-a2-mock",
  apiKey: "k",
  model: "m",
};

const PASS_CARD = {
  seat: "a2",
  picks: [],
  edge: 0,
  key_risk: "No qualified edge.",
  confidence: 0.45,
  status: "no_play",
};

const EIGHT_PICKS = Array.from({ length: 8 }, (_, idx) => ({ row: `R${idx + 1}` }));
const PROPOSE_CARD = {
  seat: "a1",
  picks: [{ row: "R3", note: "value" }, { row: "R7", note: "value" }],
  edge: 2.8,
  key_risk: "Line movement.",
  confidence: 0.62,
  status: "ok",
};

let a1Card: any;
let a2Card: any;
let managerResult: any;

describe("scorecard-mode passResult accounting (L30)", () => {
  beforeEach(() => {
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");

    a1Card = PROPOSE_CARD;
    a2Card = { ...PROPOSE_CARD, seat: "a2", picks: EIGHT_PICKS };
    managerResult = {
      ui_title: "Parlay",
      summary: "Legs R3 + R7.",
      picks: [{ row: "R3" }, { row: "R7" }],
      wageringPass: false,
      pass: false,
      components: [],
    };

    ProviderRegistry.register({
      providerName: "l30-a1-mock",
      async call() {
        return JSON.stringify(a1Card);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l30-a2-mock",
      async call() {
        return JSON.stringify(a2Card);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l30-manager-mock",
      async call() {
        return JSON.stringify(managerResult);
      },
    } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
  });

  async function runWorkflow(tag: string) {
    return executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: false,
      scorecardMode: true,
      settings: {
        appId: `l30-${tag}-${Date.now()}-${Math.random()}`,
        agents: [MANAGER, A1, A2],
        disableFallback: true,
      },
    } as any);
  }

  it("counts scorecard-mode proposals from both seats", async () => {
    const result: any = await runWorkflow("proposals");
    const pr = result.finalAnalysis.passResult;

    expect(pr).toMatchObject({
      allSpecialistsPassed: false,
      managerOverrideBlocked: false,
      specialistSeats: 2,
      specialistPasses: 0,
      specialistProposals: 2,
    });
    expect(pr.passReason).not.toBe("all_specialists_passed");
    expect(Object.keys(pr).sort()).toEqual([
      "allSpecialistsPassed",
      "managerOverrideBlocked",
      "passReason",
      "specialistPasses",
      "specialistProposals",
      "specialistSeats",
    ]);
  });

  it("counts scorecard-mode passes only when every seat returned no_play without proposals", async () => {
    a1Card = { ...PASS_CARD, seat: "a1" };
    a2Card = PASS_CARD;
    managerResult = {
      ui_title: "Pass",
      summary: "No qualified plays.",
      picks: [],
      wageringPass: true,
      pass: true,
      components: [],
    };

    const result: any = await runWorkflow("passes");
    const pr = result.finalAnalysis.passResult;

    expect(pr).toEqual({
      allSpecialistsPassed: true,
      managerOverrideBlocked: false,
      passReason: "all_specialists_passed",
      specialistSeats: 2,
      specialistPasses: 2,
      specialistProposals: 0,
    });
  });

  it("counts mixed scorecard pass and proposal seats", async () => {
    a1Card = { ...PROPOSE_CARD, seat: "a1" };
    a2Card = PASS_CARD;

    const result: any = await runWorkflow("mixed");
    const pr = result.finalAnalysis.passResult;

    expect(pr).toMatchObject({
      allSpecialistsPassed: false,
      managerOverrideBlocked: false,
      specialistSeats: 2,
      specialistPasses: 1,
      specialistProposals: 1,
    });
    expect(pr.passReason).not.toBe("all_specialists_passed");
  });
});
