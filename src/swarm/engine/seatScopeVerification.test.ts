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
import { warnManagerReconcileMismatch } from "../tools/criticAudit.ts";

const HEADER = "id|event|pick|mkt|line|odds|fairP|modelP|ev";
const ROWS = Array.from({ length: 20 }, (_, k) => {
  const id = `R${k + 1}`;
  return `${id}|Team${k} @ Team${k + 100} 10-16 19:${String(k % 60).padStart(2, "0")}|Team${k}|ml|-|-110|0.512|0.530|1.${k % 6}`;
});
const DATA = ["Board legend: id=row id, mkt=market, fairP=no-vig probability", HEADER, ...ROWS].join("\n");

const managerConfig = {
  id: "manager",
  role: "Manager Node",
  provider: "ci-ver-manager-mock",
  apiKey: "k",
  model: "m",
};
const a1Config = {
  id: "a1",
  role: "Quant Proposer",
  provider: "ci-ver-a1-mock",
  apiKey: "k",
  model: "m",
};
const a2Config = {
  id: "a2",
  role: "Market Proposer",
  provider: "ci-ver-a2-mock",
  apiKey: "k",
  model: "m",
};
const criticConfig = {
  id: "critic",
  role: "Risk Critic",
  provider: "ci-ver-critic-mock",
  apiKey: "k",
  model: "critic-model",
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

const workflowWarnings = (spy: { mock: { calls: any[][] } }) =>
  spy.mock.calls.map((args: any[]) => args.map(String).join(" "));

describe("seat-scoped verification status", () => {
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
    vi.stubEnv("NVIDIA_API_KEY", "");
    vi.stubEnv("COHERE_API_KEY", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    vi.stubEnv("SWARM_VERDICT_V1", "1");

    ProviderRegistry.register({
      providerName: "ci-ver-a1-mock",
      async call() {
        return JSON.stringify(scorecard("a1", "R3"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ver-a2-mock",
      async call() {
        return JSON.stringify(scorecard("a2", "R7"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ver-critic-mock",
      async call() {
        return JSON.stringify(CRITIC_RISKS);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ver-manager-mock",
      async call() {
        return JSON.stringify(MANAGER_DECISION);
      },
    } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
    clearRunDebugRecords();
    vi.restoreAllMocks();
  });

  it("marks a clean seat-scoped pass with accepted picks as verified and emits no verification_rejected warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      afternoonSeatScope: true,
      settings: {
        appId: `seat-scope-verified-${Date.now()}-${Math.random()}`,
        agents: [managerConfig, a1Config, a2Config],
        critic: criticConfig,
      },
    } as any);

    expect(result.finalAnalysis.picks?.map((p: any) => p.row)).toEqual(["R3", "R7"]);
    expect(result.finalAnalysis.verified).toBe(true);
    expect(result.finalAnalysis.verification).toMatchObject({
      success: true,
      method: "seat_scoped_critic_manager",
      attempts: 1,
    });
    expect(String(result.finalAnalysis.verification.detail)).toMatch(/Seat-scoped verification passed/i);
    expect(String(result.finalAnalysis.verification.detail)).toMatch(/Manager accepted 2\/2 leg\(s\)/);
    expect(result.finalAnalysis.verificationSkipped).not.toBe(true);
    expect(result.finalAnalysis.verificationSkipReason).toBeUndefined();

    const warnings = workflowWarnings(warnSpy);
    expect(warnings.some((line: string) => line.includes("verification_rejected"))).toBe(false);
    expect(warnings.some((line: string) => line.includes("picks_not_critic_approved"))).toBe(false);
    expect(warnings.filter((line: string) => line.includes("[ManagerReconcile]"))).toEqual([]);
    expect(
      (result.events || []).some((ev: any) => ev.action === "Deep Verification Passed")
    ).toBe(true);
  });

  it("keeps verified false with an explicit skip reason when seat-scoped verification is skipped", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "0");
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
      providerName: "ci-ver-a1-mock",
      async call() {
        return JSON.stringify(noPickScorecard("a1"));
      },
    } as any);
    ProviderRegistry.register({
      providerName: "ci-ver-a2-mock",
      async call() {
        return JSON.stringify(noPickScorecard("a2"));
      },
    } as any);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      afternoonSeatScope: true,
      settings: {
        appId: `seat-scope-skipped-${Date.now()}-${Math.random()}`,
        agents: [managerConfig, a1Config, a2Config],
        critic: criticConfig,
      },
    } as any);

    expect(result.finalAnalysis.verified).toBe(false);
    expect(result.finalAnalysis.verificationSkipped).toBe(true);
    expect(result.finalAnalysis.verificationSkipReason).toBe("no_proposed_legs");
    expect(result.finalAnalysis.verification).toMatchObject({
      success: false,
      skipped: true,
      skipReason: "no_proposed_legs",
    });
    expect(String(result.finalAnalysis.verification.detail)).toMatch(/Deep verification skipped: no_proposed_legs/);
    const warnings = workflowWarnings(warnSpy);
    expect(warnings.some((line: string) => line.includes("reasonCode=verification_rejected"))).toBe(false);
    const skipEvent = (result.events || []).find((ev: any) => ev.action === "Deep Verification Skipped");
    expect(skipEvent).toBeTruthy();
    expect(skipEvent.output?.skipReason).toBe("no_proposed_legs");
  });

  it("logs verification_rejected once for a genuinely rejected pass", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const report: any = {
      picks: [{ row: "R1", eventId: "evt-1", side: "Team1 ML" }],
      wageringPass: false,
      pass: false,
      criticApproved: true,
      verified: false,
      verification: { success: false, reasons: ["critic rejected the leg"] },
    };
    const options: any = {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      verificationSuccess: false,
      verificationApproved: false,
      hadDeterministicVetoes: true,
      deterministicVetoes: ["critic rejected the leg"],
      proposedPicks: report.picks,
    };

    const line = warnManagerReconcileMismatch(report, options, {
      runId: "wf-verification-rejected",
      gameId: "evt-1",
    });

    expect(String(line)).toContain("reasonCode=verification_rejected");
    const rejectedWarnings = workflowWarnings(warnSpy).filter((entry: string) =>
      entry.includes("verification_rejected")
    );
    expect(rejectedWarnings).toHaveLength(1);
    expect(rejectedWarnings[0]).toContain("[ManagerReconcile]");
  });
});
