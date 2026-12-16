import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSwarmServer } from "./server.ts";
import { globalFeedbackEngine, analystLedger } from "./feedback.ts";
import { MemoryCortex } from "./memory.ts";
import { createSwarmClient } from "./client.ts";
import { globalSpecialistProfiler } from "./loadBalancer.ts";
import { observationsForApp } from "./feedback/probabilityCalibration.ts";

/**
 * F-15: a free Render instance sleeps between a workflow and its result. When feedback arrives,
 * the process may have restarted, so the in-memory outcome repository is empty. The route must read
 * the saved outcome record back from Qdrant and still credit the seats that made the call.
 */
describe("feedback after a cold boot", () => {
  let server: any;
  let cortex: MemoryCortex;
  let baseUrl: string;
  const repository = globalFeedbackEngine.getKnowledgeRepository();

  beforeEach(async () => {
    vi.stubEnv("SWARM_APP_TOKENS", "duelodds:duelodds-token");
    cortex = new MemoryCortex({ defaultAppId: "duelodds" });
    server = createSwarmServer({ cors: true, defaultCortex: cortex });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    repository.setLearningStore(null);
    repository.clear();
    analystLedger.clear();
    vi.unstubAllEnvs();
    if (server) server.close();
  });

  it("credits the saved seats when the in-memory repository is empty", async () => {
    const workflowId = `wf-cold-${Date.now()}`;
    // The workflow's point survives in the cortex; the process memory does not.
    await cortex.store("Grade the board", {
      workflowId,
      originApp: "duelodds",
      domain: "odds",
      memoryType: "judgment",
    });
    repository.clear();
    analystLedger.clear();

    const savedOutcome: Record<string, any> = {
      id: `outcome-${workflowId}`,
      workflowId,
      appId: "duelodds",
      agentRoles: ["Quant Proposer", "Market Proposer"],
      seatOutcomes: [
        { seat: "Quant Proposer", outcome: "win" },
        { seat: "Market Proposer", outcome: "win" },
      ],
      metrics: {},
      timestamp: Date.now(),
    };
    const store = {
      loadOutcomeByWorkflowId: vi.fn(async () => savedOutcome),
      saveOutcome: vi.fn(async () => {}),
      saveLedgerEntry: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
    };
    repository.setLearningStore(store as any);

    const res = await fetch(`${baseUrl}/api/swarm/feedback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer duelodds-token",
      },
      body: JSON.stringify({ workflowId, outcome: "win" }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ledgerUpdated).toBe(true);
    expect(store.loadOutcomeByWorkflowId).toHaveBeenCalledWith(workflowId, "duelodds");
    expect(analystLedger.getRecord("duelodds", "Quant Proposer")?.wins).toBe(1);
    expect(analystLedger.getRecord("duelodds", "Market Proposer")?.wins).toBe(1);

    // The saved record is marked graded so a repeat call is a duplicate, not a second credit.
    expect(savedOutcome.feedbackProcessed).toBe(true);
    expect(store.saveOutcome).toHaveBeenCalled();

    const repeat = await fetch(`${baseUrl}/api/swarm/feedback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer duelodds-token",
      },
      body: JSON.stringify({ workflowId, outcome: "win" }),
    });
    expect(repeat.status).toBe(200);
    expect(analystLedger.getRecord("duelodds", "Quant Proposer")?.wins).toBe(1);
  });

  it("embedded submitFeedback: home win with an away seat pick credits each seat its own pick", async () => {
    const appId = "embedded-f1-app";
    const workflowId = "wf-embedded-f1-away-pick";
    analystLedger.clear();
    globalSpecialistProfiler.reset();
    repository.clear();
    await repository.recordOutcome({
      id: `outcome-${workflowId}`,
      workflowId,
      appId,
      task: "embedded F1 test",
      finalInsightSnippet: "",
      metrics: {},
      agentRoles: ["Quant Proposer", "Market Proposer", "Risk Critic"],
      timestamp: Date.now(),
    } as any);

    const client = createSwarmClient({ mode: "embedded", appId });
    const body = await client.submitFeedback({
      workflowId,
      outcome: "loss",
      predictionCorrect: false,
      probabilityOutcome: "win",
      homeWin: true,
      homeScore: 110,
      awayScore: 102,
      predictedProbability: 0.65,
      seatOutcomes: [
        { seat: "Quant Proposer", outcome: "win" },
        { seat: "Market Proposer", outcome: "loss" },
      ],
    });

    expect(body).toMatchObject({
      outcome: "loss",
      probabilityOutcome: "win",
      predictionCorrect: false,
      ledgerUpdated: true,
    });
    expect(analystLedger.getRecord(appId, "Quant Proposer")?.wins).toBe(1);
    expect(analystLedger.getRecord(appId, "Market Proposer")?.losses).toBe(1);
    expect(analystLedger.getRecord(appId, "Risk Critic")).toBeUndefined();
    expect(observationsForApp(appId).find((row) => row.workflowId === workflowId)?.outcome).toBe(1.0);
  });
});
