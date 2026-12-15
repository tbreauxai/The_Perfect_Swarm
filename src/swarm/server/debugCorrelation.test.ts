import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock("../engine/index.ts", async (orig) => {
  const real: any = await orig();
  return { ...real, executeSwarmWorkflow: execMock };
});

import { createSwarmServer } from "./app.ts";
import { globalAsyncJobs } from "./asyncJobs.ts";

function makeApp() {
  const base = createSwarmServer({ defaultSettings: { appId: "duelodds" } });
  const app = new Hono();
  app.use("*", async (c: any, next: any) => {
    c.set("callerAppId", "duelodds");
    await next();
  });
  app.route("/", base);
  return app;
}

describe("DEBUG_CORRELATION X-Workflow-Id header (W1-SW-CORR)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network blocked in test"); }));
    execMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("omits X-Workflow-Id on analyze, status, and stream when DEBUG_CORRELATION is unset", async () => {
    execMock.mockResolvedValue({ workflowId: "wf-off-1", finalAnswer: "ok" });
    const app = makeApp();

    const syncRes = await app.fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "judge",
          data: { g: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
        }),
      }),
    );
    expect(syncRes.status).toBe(200);
    expect(syncRes.headers.get("X-Workflow-Id")).toBeNull();

    const asyncRes = await app.fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Prefer: "respond-async" },
        body: JSON.stringify({
          task: "judge",
          data: { g: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
        }),
      }),
    );
    expect(asyncRes.status).toBe(202);
    expect(asyncRes.headers.get("X-Workflow-Id")).toBeNull();
    const { workflowId } = await asyncRes.json();
    await globalAsyncJobs.drain();

    const statusRes = await app.fetch(
      new Request(`http://localhost/api/swarm/analyze/status/${workflowId}`),
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("X-Workflow-Id")).toBeNull();

    const sseRes = await app.fetch(
      new Request("http://localhost/api/swarm/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "judge",
          data: { g: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
        }),
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("X-Workflow-Id")).toBeNull();
  });

  it("echoes X-Workflow-Id on analyze (sync & async), status, and SSE stream when DEBUG_CORRELATION=1", async () => {
    vi.stubEnv("DEBUG_CORRELATION", "1");
    execMock.mockImplementation(async (p: any) => ({
      workflowId: (p.context as any)?.id || "wf-on-1",
      finalAnswer: "ok",
    }));
    const app = makeApp();

    const syncRes = await app.fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "judge",
          data: { g: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
        }),
      }),
    );
    expect(syncRes.status).toBe(200);
    const syncBody = await syncRes.json();
    expect(syncRes.headers.get("X-Workflow-Id")).toBe(syncBody.workflowId);

    const asyncRes = await app.fetch(
      new Request("http://localhost/api/swarm/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Prefer: "respond-async" },
        body: JSON.stringify({
          task: "judge",
          data: { g: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
        }),
      }),
    );
    expect(asyncRes.status).toBe(202);
    const { workflowId } = await asyncRes.json();
    expect(asyncRes.headers.get("X-Workflow-Id")).toBe(workflowId);
    await globalAsyncJobs.drain();

    const statusRes = await app.fetch(
      new Request(`http://localhost/api/swarm/analyze/status/${workflowId}`),
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("X-Workflow-Id")).toBe(workflowId);

    const sseRes = await app.fetch(
      new Request("http://localhost/api/swarm/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          task: "judge",
          data: { g: 1 },
          agents: [{ id: "a1", role: "Analyst", provider: "simulated", model: "mock" }],
        }),
      }),
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("X-Workflow-Id")).toBeTruthy();
  });
});
