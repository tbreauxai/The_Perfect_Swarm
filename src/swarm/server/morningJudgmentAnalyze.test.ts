import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock("../engine/index.ts", async (orig) => {
  const real: any = await orig();
  return { ...real, executeSwarmWorkflow: execMock };
});

import { registerAnalyzeRoutes } from "./routes/analyze.ts";
import { resolveSwarmAgents } from "../engine/agentResolution.ts";

function makeApp() {
  const app = new Hono();
  registerAnalyzeRoutes(app, {
    defaultSettings: { appId: "duelodds" },
    defaultAi: undefined,
    defaultCortex: undefined,
    swarmBodyLimit: async (_c: any, next: any) => next(),
  } as any);
  return app;
}

describe("POST /api/swarm/analyze morning-judgment default seats (S2)", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "gem-key");
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key");
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-v1-test-key");
    vi.stubEnv("MISTRAL_API_KEY", "mis-key");
    execMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("injects buildDefaultAgents(env) with one-Groq-seat filter and responseSchema=morning_judge when metadata.source is duelodds-morning-judgment and agents are empty", async () => {
    execMock.mockImplementation(async (params: any) => {
      const resolved = resolveSwarmAgents(params.settings, undefined);
      return {
        workflowId: "wf-morning-1",
        finalAnalysis: { schemaVersion: 2 },
        resolvedCount: resolved.analysts.length,
      };
    });

    const res = await makeApp().fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "Judge NBA game",
          data: { eventId: "nba-1" },
          agents: [],
          metadata: { source: "duelodds-morning-judgment" },
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(execMock).toHaveBeenCalledTimes(1);
    const passedSettings = execMock.mock.calls[0]?.[0]?.settings;
    expect(passedSettings?.responseSchema).toBe("morning_judge");
    expect(passedSettings?.agents.map((a: any) => `${a.id}:${a.provider}:${a.model}`)).toEqual([
      "a1:gemini:gemini-3.1-flash-lite",
      "a2:groq:openai/gpt-oss-120b",
      "critic:openrouter:nvidia/nemotron-3.5-lightning:free",
      "manager:mistral:mistral-small-latest",
    ]);
    const groqCount = passedSettings?.agents.filter(
      (a: any) => a.provider === "groq" || String(a.model).includes("gpt-oss"),
    ).length;
    expect(groqCount).toBe(1);
  });

  it("forces enableDeepAnalysis false for morning-judgment runs and logs the override once", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    execMock.mockResolvedValue({ workflowId: "wf-morning-force-false", finalAnalysis: {} });

    const res = await makeApp().fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "Judge NBA game",
          data: { eventId: "nba-1" },
          agents: [],
          metadata: { source: "duelodds-morning-judgment" },
          enableDeepAnalysis: true,
          settings: { enableDeepAnalysis: true },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const passed = execMock.mock.calls[0]?.[0];
    expect(passed?.enableDeepAnalysis).toBe(false);
    expect(passed?.settings?.enableDeepAnalysis).toBe(false);
    const overrideLogs = warn.mock.calls.filter((c) => String(c[0]).includes('enableDeepAnalysis=true'));
    expect(overrideLogs).toHaveLength(1);
  });

  it("keeps enableDeepAnalysis true on non-morning on-demand runs", async () => {
    execMock.mockResolvedValue({ workflowId: "wf-on-demand-true", finalAnalysis: {} });

    const res = await makeApp().fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "Analyze general query",
          data: { q: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
          enableDeepAnalysis: true,
          settings: { enableDeepAnalysis: true },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const passed = execMock.mock.calls[0]?.[0];
    expect(passed?.enableDeepAnalysis).toBe(true);
    expect(passed?.settings?.enableDeepAnalysis).toBe(true);
  });

  it("leaves explicit agents untouched even when metadata.source is duelodds-morning-judgment", async () => {
    execMock.mockResolvedValue({ workflowId: "wf-custom-1", finalAnalysis: {} });
    const customAgents = [
      { id: "a1", role: "Analyst", provider: "simulated", model: "sim-a1" },
      { id: "manager", role: "Manager Node", provider: "simulated", model: "sim-mgr" },
    ];

    const res = await makeApp().fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "Judge NBA game",
          data: { eventId: "nba-1" },
          agents: customAgents,
          metadata: { source: "duelodds-morning-judgment" },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const passedSettings = execMock.mock.calls[0]?.[0]?.settings;
    expect(passedSettings?.agents).toEqual(customAgents);
    expect(passedSettings?.responseSchema).toBeUndefined();
  });

  it("refuses an unrelated no-agents analyze request instead of running it", async () => {
    execMock.mockResolvedValue({ workflowId: "wf-other-1", finalAnalysis: {} });

    const res = await makeApp().fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "Analyze general query",
          data: { q: 1 },
          agents: [],
          metadata: { source: "other-caller" },
        }),
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe("analyst_not_configured");
    // No seats injected, and no run started.
    expect(execMock).not.toHaveBeenCalled();
  });
});
