import { describe, expect, it, afterEach, vi } from "vitest";
import { Agent } from "../agent.ts";
import { SwarmContext } from "../context.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ToolRegistry } from "../tools/index.ts";
import { createAnalystExecutor } from "./analystExecution.ts";
import { DEFAULT_SEAT_MAX_OUTPUT_TOKENS, registerTestProviderProfile, clearTestProviderProfiles } from "../providers/profiles/registry.ts";
import { simulatedProfile } from "../providers/profiles/simulated.ts";

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_provider: any, fn: () => Promise<any>) => fn(),
};

const SLATE =
  "event_id=evt-l26 | sport=basketball_nba | Team A @ Team B | commence=2026-12-17T01:00:00.000Z | rows=R1:ML Team A(-110) price=fair";

function makeExecutor(scorecardMode: boolean) {
  return createAnalystExecutor({
    task: "Audit the slate",
    chunks: [SLATE],
    profile: {},
    historicalContext: "",
    targetAppId: "duelodds",
    context: new SwarmContext(),
    toolRegistry: new ToolRegistry([]),
    analystClusterMap: new Map(),
    bypassCache: true,
    scorecardMode,
  });
}

describe("early Risk Critic reasoning configuration", () => {
  afterEach(() => clearTestProviderProfiles());

  it("keeps critic reasoning on in scorecard mode with no invented 800-token scorecard cap", async () => {
    const configs: any[] = [];
    const critic: any = {
      id: "critic",
      role: "Risk Critic",
      provider: "openrouter",
      modelName: "nvidia/nemotron-3.5-lightning:free",
      setSystemInstruction: vi.fn(),
      async run(_prompt: string, _context: unknown, config: any) {
        configs.push(config);
        return JSON.stringify({
          seat: "critic",
          picks: [],
          edge: 0,
          key_risk: "none",
          confidence: 0.5,
          status: "no_play",
        });
      },
    };

    await makeExecutor(true)(critic, SLATE, 0);

    expect(configs.length).toBeGreaterThan(0);
    expect(configs[0].reasoning?.enabled).not.toBe(false);
    expect(configs[0].reasoning).not.toEqual({ enabled: false, exclude: true });
    expect(configs[0].maxTokens).toBeUndefined();
    expect(configs[0].maxTokensCap).toBeUndefined();
  });

  it("keeps critic reasoning on in classic early-critic mode too", async () => {
    const configs: any[] = [];
    const critic: any = {
      id: "critic",
      role: "Risk Critic",
      provider: "openrouter",
      modelName: "nvidia/nemotron-3.5-lightning:free",
      setSystemInstruction: vi.fn(),
      async run(_prompt: string, _context: unknown, config: any) {
        configs.push(config);
        return JSON.stringify({
          criticApproved: true,
          wageringPass: false,
          pass: true,
          verdict: "approve",
          flags: [],
        });
      },
    };

    await makeExecutor(false)(critic, SLATE, 0);

    expect(configs.length).toBeGreaterThan(0);
    expect(configs[0].reasoning?.enabled).not.toBe(false);
    expect(configs[0].reasoning).not.toEqual({ enabled: false, exclude: true });
  });

  it("keeps reasoning on for the early critic and does not fall back when the primary succeeds", async () => {
    let adapterOptions: any = null;
    let fallbackCalls = 0;
    for (const mockName of ["l26-primary-mock", "l26-fallback-mock"]) {
      registerTestProviderProfile(mockName, { ...simulatedProfile, id: mockName as any, testOnly: true });
    }
    ProviderRegistry.register({
      providerName: "l26-primary-mock",
      async call(options: any) {
        adapterOptions = options;
        return JSON.stringify({
          seat: "critic",
          picks: [],
          edge: 0,
          key_risk: "none",
          confidence: 0.5,
          status: "no_play",
        });
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l26-fallback-mock",
      async call() {
        fallbackCalls++;
        return JSON.stringify({
          seat: "critic",
          picks: [],
          edge: 0,
          key_risk: "none",
          confidence: 0.5,
          status: "no_play",
        });
      },
    } as any);

    const critic = new Agent(
      "Risk Critic",
      "nvidia/nemotron-3.5-lightning:free",
      "l26-primary-mock" as any,
      "sk-or-v1-test",
      undefined,
      [{ provider: "l26-fallback-mock" as any, modelName: "gemini-3.5-flash-lite", apiKey: "fallback-key" }],
      lbStub,
      "critic",
    );
    critic.preserveFallbackOrder = true;

    await makeExecutor(true)(critic, SLATE, 0);

    expect(adapterOptions?.config?.reasoning?.enabled).not.toBe(false);
    expect(adapterOptions?.config?.reasoning).not.toEqual({ enabled: false, exclude: true });
    expect(adapterOptions?.config?.maxTokensCap).toBeUndefined();
    expect(fallbackCalls).toBe(0);
  });

  it("does not add reasoning control to non-critic seats", async () => {
    const configs: any[] = [];
    const analyst: any = {
      id: "a1",
      role: "Quant Proposer",
      provider: "openrouter",
      modelName: "nvidia/nemotron-3.5-lightning:free",
      setSystemInstruction: vi.fn(),
      async run(_prompt: string, _context: unknown, config: any) {
        configs.push(config);
        return JSON.stringify({ insights: [], anomalies: [], summary: "ok", picks: [] });
      },
    };

    await makeExecutor(false)(analyst, SLATE, 0);

    expect(configs.length).toBeGreaterThan(0);
    expect(configs[0].reasoning).toBeUndefined();
  });
});
