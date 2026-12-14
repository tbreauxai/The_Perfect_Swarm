import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSwarmServer } from "../server.ts";
import { globalFeedbackEngine, analystLedger } from "../feedback.ts";
import { MemoryCortex } from "../memory.ts";

/**
 * 3.1 signal persistence on the swarm side: the feedback route keeps the workflow's
 * ensembleProb, ci95 and seatVotes on its record. An absent signal stays absent, and a
 * JSON null must never be stored as 0.
 */
describe("feedback route signal persistence", () => {
  let server: any;
  let baseUrl: string;
  const repository = globalFeedbackEngine.getKnowledgeRepository();

  beforeEach(async () => {
    vi.stubEnv("SWARM_APP_TOKENS", "duelodds:duelodds-token");
    const cortex = new MemoryCortex({ defaultAppId: "duelodds" });
    server = createSwarmServer({ cors: true, defaultCortex: cortex });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    repository.clear();
    analystLedger.clear();
    vi.unstubAllEnvs();
    if (server) server.close();
  });

  function seedRecord(workflowId: string) {
    repository.recordOutcome({
      id: `outcome-${workflowId}`,
      workflowId,
      appId: "duelodds",
      task: "Grade the board",
      agentRoles: ["Quant Proposer"],
      metrics: {},
      timestamp: Date.now(),
    } as any);
  }

  function postFeedback(body: Record<string, any>) {
    return fetch(`${baseUrl}/api/swarm/feedback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer duelodds-token",
      },
      body: JSON.stringify({ appId: "duelodds", sportKey: "basketball_nba", market: "h2h", ...body }),
    });
  }

  it("stores ensembleProb, ci95 and seatVotes on the workflow record", async () => {
    const workflowId = `wf-signals-ok-${Date.now()}`;
    seedRecord(workflowId);

    const res = await postFeedback({
      workflowId,
      outcome: "win",
      ensembleProb: 0.61,
      ci95: [0.55, 0.67],
      seatVotes: [{ seat: "quant", prob: 0.62 }],
    });
    expect(res.status).toBe(200);

    const record = repository
      .queryOutcomes()
      .find((outcome: any) => outcome.workflowId === workflowId) as any;
    expect(record).toBeTruthy();
    expect(record.ensembleProb).toBe(0.61);
    expect(record.ci95).toEqual([0.55, 0.67]);
    expect(record.seatVotes).toEqual([{ seat: "quant", prob: 0.62 }]);
  });

  it("stores nothing for an absent or null signal instead of a zero", async () => {
    const workflowId = `wf-signals-null-${Date.now()}`;
    seedRecord(workflowId);

    const res = await postFeedback({
      workflowId,
      outcome: "win",
      ensembleProb: null,
      ci95: [null, 0.5],
      seatVotes: [{ seat: "", prob: 0 }],
    });
    expect(res.status).toBe(200);

    const record = repository
      .queryOutcomes()
      .find((outcome: any) => outcome.workflowId === workflowId) as any;
    expect(record).toBeTruthy();
    expect(record).not.toHaveProperty("ensembleProb");
    expect(record).not.toHaveProperty("ci95");
    expect(record).not.toHaveProperty("seatVotes");
  });
});
