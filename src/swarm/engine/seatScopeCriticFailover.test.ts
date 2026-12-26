import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";
import { clearRunDebugRecords } from "./runDebugRecord.ts";

const HEADER = "id|event|pick|mkt|line|odds|fairP|modelP|ev";
const ROWS = Array.from({ length: 20 }, (_, k) => {
  const id = `R${k + 1}`;
  return `${id}|Team${k} @ Team${k + 100} 10-16 19:${String(k % 60).padStart(2, "0")}|Team${k}|ml|-|-110|0.512|0.530|1.${k % 6}`;
});
const DATA = ["Board legend: id=row id, mkt=market, fairP=no-vig probability", HEADER, ...ROWS].join("\n");

const managerConfig = {
  id: "manager",
  role: "Manager Node",
  provider: "ci-ss-manager-mock",
  apiKey: "k",
  model: "m",
};
const a1Config = {
  id: "a1",
  role: "Quant Proposer",
  provider: "ci-ss-a1-mock",
  apiKey: "k",
  model: "m",
};
const a2Config = {
  id: "a2",
  role: "Market Proposer",
  provider: "ci-ss-a2-mock",
  apiKey: "k",
  model: "m",
};
const criticConfig = {
  id: "critic",
  role: "Risk Critic",
  provider: "ci-ss-critic-primary-mock",
  apiKey: "k",
  model: "primary-model",
  fallbackProviders: [
    { provider: "ci-ss-critic-fallback-mock", model: "fallback-model", apiKey: "k" },
  ],
};

const scorecard = (seat: string, row: string) => ({
  seat,
  picks: [{ row, note: `price edge on ${row}` }],
  parlay: { rows: [row], targetFit: "in" },
  edge: 2.1,
  key_risk: "late line movement",
  confidence: 0.61,
  status: "ok",
});

const CRITIC_RISKS = {
  seat: "critic",
  legs: [
    {
      legId: "L1",
      row: "R3",
      severity: "low",
      risks: [{ risk: "late injury news", severity: "low", whyLegMayFail: "a starter could sit" }],
    },
    {
      legId: "L2",
      row: "R7",
      severity: "medium",
      risks: [{ risk: "line movement", severity: "medium", whyLegMayFail: "price could move" }],
    },
  ],
};

const MANAGER_DECISION = {
  seat: "manager",
  targetLegs: 2,
  decisions: [
    { legId: "L1", row: "R3", decision: "accept", reason: "low risk and stable price" },
    { legId: "L2", row: "R7", decision: "accept", reason: "medium risk accepted for scope" },
  ],
  acceptedLegIds: ["L1", "L2"],
  declined: [],
  parlay: { legIds: ["L1", "L2"], reason: "Both legs accepted by the manager." },
  needsSecondRound: false,
  managerBrief: "Keep both proposed legs.",
};

describe("afternoon seat scope critic failover", () => {
  let primaryCriticCalls = 0;
  let fallbackCriticCalls = 0;

  beforeEach(() => {
    primaryCriticCalls = 0;
    fallbackCriticCalls = 0;
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    clearRunDebugRecords();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("NVIDIA_API_KEY", "");
    vi.stubEnv("COHERE_API_KEY", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");

    ProviderRegistry.register({
      providerName: "ci-ss-a1-mock",
      async call() {
        return JSON.stringify(scorecard("a1", "R3"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-a2-mock",
      async call() {
        return JSON.stringify(scorecard("a2", "R7"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-critic-primary-mock",
      async call() {
        primaryCriticCalls += 1;
        throw new Error("NVIDIA timed out");
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-critic-fallback-mock",
      async call() {
        fallbackCriticCalls += 1;
        return JSON.stringify(CRITIC_RISKS);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-manager-mock",
      async call() {
        return JSON.stringify(MANAGER_DECISION);
      },
    } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
    clearRunDebugRecords();
  });

  it("continues and uses the critic answer when the primary times out and the failover answers", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      afternoonSeatScope: true,
      settings: {
        appId: `seat-scope-failover-${Date.now()}-${Math.random()}`,
        agents: [managerConfig, a1Config, a2Config],
        critic: criticConfig,
      },
    } as any);

    expect(primaryCriticCalls).toBeGreaterThanOrEqual(1);
    expect(fallbackCriticCalls).toBeGreaterThanOrEqual(1);
    const criticFailover = (result.events || []).find(
      (ev: any) =>
        /critic/i.test(String(ev.agentRole || "")) &&
        String(ev.action || "").startsWith("Completed execution via failover")
    );
    expect(criticFailover).toBeTruthy();
    expect(String(criticFailover.modelName)).toContain("ci-ss-critic-fallback-mock");

    expect(result.finalAnalysis.criticUnavailable).not.toBe(true);
    expect(result.finalAnalysis.criticStatus).not.toBe("unavailable");
    expect(result.finalAnalysis.finalOutcome).not.toBe("critic_unavailable");
    expect(result.finalAnalysis.criticRisks?.legs?.length).toBe(2);
    expect(result.finalAnalysis.picks?.map((p: any) => p.row)).toEqual(["R3", "R7"]);
    expect(result.status).not.toBe("partial");
  });

  it("with afternoon seat scope on and settings.scorecardMode, runs the scoped pass when scorecardMode is omitted", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      afternoonSeatScope: true,
      settings: {
        appId: `seat-scope-settings-scorecard-${Date.now()}-${Math.random()}`,
        agents: [managerConfig, a1Config, a2Config],
        critic: criticConfig,
        scorecardMode: true,
      },
    } as any);

    const deferred = (result.events || []).find(
      (ev: any) => ev.action === "Seat Scope — Critic Deferred to Scoped Pass"
    );
    expect(deferred).toBeTruthy();
    expect(primaryCriticCalls).toBeGreaterThanOrEqual(1);
    expect(fallbackCriticCalls).toBeGreaterThanOrEqual(1);
    const criticFailover = (result.events || []).find(
      (ev: any) =>
        /critic/i.test(String(ev.agentRole || "")) &&
        String(ev.action || "").startsWith("Completed execution via failover")
    );
    expect(criticFailover).toBeTruthy();
    expect(result.finalAnalysis.criticRisks?.legs?.length).toBe(2);
  });

  it("with afternoon seat scope on and no scorecardMode, runs the critic normally instead of skipping it", async () => {
    ProviderRegistry.register({
      providerName: "ci-ss-a1-mock",
      async call(o: any) {
        if (String(o?.prompt || "").includes("OUTPUT FORMAT (scorecard mode")) {
          return JSON.stringify(scorecard("a1", "R3"));
        }
        return JSON.stringify({ insights: ["value on R3"], anomalies: [], summary: "R3 lean", picks: [{ row: "R3", side: "Team3 ML" }] });
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-a2-mock",
      async call(o: any) {
        if (String(o?.prompt || "").includes("OUTPUT FORMAT (scorecard mode")) {
          return JSON.stringify(scorecard("a2", "R7"));
        }
        return JSON.stringify({ insights: ["value on R7"], anomalies: [], summary: "R7 lean", picks: [{ row: "R7", side: "Team7 ML" }] });
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-critic-fallback-mock",
      async call() {
        fallbackCriticCalls += 1;
        return JSON.stringify({
          verdict: "approve",
          pass: true,
          summary: "legs look sound",
          vetoedLegs: [],
          vetoedClaims: [],
        });
      },
    } as any);

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: false,
      afternoonSeatScope: true,
      settings: {
        appId: `seat-scope-no-scorecard-${Date.now()}-${Math.random()}`,
        agents: [managerConfig, a1Config, a2Config, criticConfig],
      },
    } as any);

    expect(primaryCriticCalls).toBeGreaterThanOrEqual(1);
    expect(fallbackCriticCalls).toBeGreaterThanOrEqual(1);
    const deferred = (result.events || []).find(
      (ev: any) =>
        ev.action === "Seat Scope — Critic Deferred to Scoped Pass" ||
        /critic runs later/i.test(String(ev.prompt || ""))
    );
    expect(deferred).toBeUndefined();
  });

  it("skips critic and manager with a no-proposed-legs reason when no analyst proposed a leg", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "0");
    let managerCalls = 0;
    let criticCalls = 0;
    const noPickScorecard = (seat: string) => ({
      seat,
      picks: [],
      parlay: { rows: [], targetFit: "in" },
      edge: 0,
      key_risk: "none",
      confidence: 0.5,
      status: "ok",
    });
    ProviderRegistry.register({
      providerName: "ci-ss-a1-mock",
      async call() {
        return JSON.stringify(noPickScorecard("a1"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-a2-mock",
      async call() {
        return JSON.stringify(noPickScorecard("a2"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-critic-primary-mock",
      async call() {
        criticCalls += 1;
        return JSON.stringify(CRITIC_RISKS);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ss-manager-mock",
      async call() {
        managerCalls += 1;
        return JSON.stringify(MANAGER_DECISION);
      },
    } as any);

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      afternoonSeatScope: true,
      settings: {
        appId: `seat-scope-no-legs-${Date.now()}-${Math.random()}`,
        agents: [managerConfig, a1Config, a2Config],
        critic: criticConfig,
      },
    } as any);

    expect(result.finalAnalysis.seat_scope_metrics?.skipped).toBe("no_proposed_legs");
    expect(result.finalAnalysis.ui_title).toMatch(/no play/i);
    expect(result.finalAnalysis.ui_title).not.toMatch(/critic unavailable|risk critic unavailable/i);
    expect(result.finalAnalysis.reason).toMatch(/no leg was proposed/i);
    expect(result.finalAnalysis.reason).not.toMatch(/critic unavailable|risk critic unavailable/i);
    expect(result.finalAnalysis.summary).not.toMatch(/critic unavailable|risk critic unavailable/i);
    expect(result.finalAnalysis.analysis).not.toMatch(/critic unavailable|risk critic unavailable/i);
    expect(result.finalAnalysis.criticUnavailable).not.toBe(true);
    expect(result.finalAnalysis.finalOutcome).not.toBe("critic_unavailable");
    expect(criticCalls).toBe(0);
    expect(managerCalls).toBe(0);
    expect((result.events || []).some((ev: any) => /critic unavailable/i.test(String(ev.action || "")))).toBe(false);
  });
});
