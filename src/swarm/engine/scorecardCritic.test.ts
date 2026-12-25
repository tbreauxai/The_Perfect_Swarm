import { describe, expect, it, vi } from "vitest";
import { SwarmContext } from "../context.ts";
import { getDegraded, recordDegraded } from "./partialResult.ts";
import * as scorecardCriticModule from "./scorecardCritic.ts";
import {
  runScorecardCritic,
  SCORECARD_CRITIC_SYSTEM_INSTRUCTION,
} from "./scorecardCritic.ts";

describe("scorecard critic provider configuration", () => {
  it("sends no invented 2000-token cap and keeps OpenRouter reasoning ON", async () => {
    const configs: any[] = [];
    const critic = {
      role: "Test Critic",
      provider: "openrouter",
      modelName: "test-model",
      setSystemInstruction: vi.fn(),
      async run(_prompt: string, _context: SwarmContext, config: any) {
        configs.push(config);
        return JSON.stringify({
          seat: "critic",
          picks: [],
          edge: 0,
          key_risk: "none",
          confidence: 0.5,
          status: "ok",
          row_risks: [],
        });
      },
    };

    await runScorecardCritic({
      critic: critic as any,
      blackboard: {
        brief: "test",
        scorecards: [],
        degraded: [],
        citedRows: [],
        unknownRows: [],
      },
      context: new SwarmContext(),
      bypassCache: false,
    });

    expect('SCORECARD_CRITIC_MAX_TOKENS' in scorecardCriticModule).toBe(false);
    expect(configs[0]?.maxTokens).toBeUndefined();
    expect(configs[0]?.maxTokensCap).toBeUndefined();
    expect(configs[0]?.reasoning).toBeUndefined();
  });

  it("supersedes an early unstructured critic entry and clears stale critic degraded marks on a valid scorecard", async () => {
    let criticPrompt = "";
    const critic = {
      id: "critic",
      role: "Scorecard Critic",
      provider: "openrouter",
      modelName: "test-model",
      setSystemInstruction: vi.fn(),
      async run(prompt: string) {
        criticPrompt = prompt;
        return JSON.stringify({
          seat: "critic",
          picks: [{ row: "R12" }],
          edge: 0.5,
          key_risk: "late scratch",
          confidence: 0.5,
          status: "ok",
          row_risks: [{ row: "R12", key_risk: "late scratch" }],
        });
      },
    };
    const context = new SwarmContext();
    recordDegraded(context, "critic");
    recordDegraded(context, "risk-seat");
    const blackboard: any = {
      brief: "test",
      scorecards: [
        {
          seat: "a1",
          role: "Quant Analyst",
          picks: [{ row: "R12" }],
          edge: 2,
          key_risk: "thin line",
          confidence: 0.6,
          status: "ok",
        },
        {
          seat: "risk-seat",
          role: "Risk Critic",
          unstructured: true,
          text: "Vetoed leg 1: the home side is too risky. NO BET.",
        },
      ],
      degraded: ["critic", "risk-seat"],
      citedRows: [{ row: "R12", line: "R12|Team @ Team" }],
      unknownRows: [],
    };

    const entry = await runScorecardCritic({
      critic: critic as any,
      blackboard,
      context,
      bypassCache: false,
      analysts: [{ id: "risk-seat", role: "Risk Critic" } as any],
    });

    expect(entry).toMatchObject({ status: "ok", picks: [{ row: "R12" }] });
    expect(blackboard.scorecards.map((sc: any) => sc.seat)).toEqual(["a1"]);
    expect(blackboard.degraded).not.toContain("critic");
    expect(blackboard.degraded).not.toContain("risk-seat");
    expect(getDegraded(context)).not.toContain("critic");
    expect(getDegraded(context)).not.toContain("risk-seat");
    expect(criticPrompt).not.toContain("Vetoed leg 1");
    expect(criticPrompt).toContain("a1");
  });

  it("L39b: aligns the stage-2 critic system with the scorecard schema and rejects corrupted JSON", async () => {
    let calls = 0;
    const setSystemInstruction = vi.fn();
    const critic = {
      id: "critic",
      role: "Scorecard Critic",
      provider: "openrouter",
      modelName: "test-model",
      setSystemInstruction,
      async run() {
        calls++;
        return '{\\"seat\\":\\"critic\\",\\"picks\\":[{\\"row\\":\\"R12\\"}]}';
      },
    };
    const context = new SwarmContext();
    const blackboard: any = {
      brief: "test",
      scorecards: [],
      degraded: [],
      citedRows: [{ row: "R12", line: "R12|Home @ Away" }],
      unknownRows: [],
    };
    const entry = await runScorecardCritic({
      critic: critic as any,
      blackboard,
      context,
      bypassCache: false,
    });

    expect(calls).toBe(2);
    expect(entry).toMatchObject({ seat: "critic", unstructured: true });
    expect(getDegraded(context)).toContain("critic");
    expect(blackboard.scorecards.some((sc: any) => sc.seat === "critic")).toBe(false);
    expect(setSystemInstruction).toHaveBeenCalledWith(SCORECARD_CRITIC_SYSTEM_INSTRUCTION);
    expect(SCORECARD_CRITIC_SYSTEM_INSTRUCTION).toContain("ONE scorecard JSON object");
    expect(SCORECARD_CRITIC_SYSTEM_INSTRUCTION).toContain("Do not reply with verdict-shaped JSON");
    expect(SCORECARD_CRITIC_SYSTEM_INSTRUCTION).toContain("row_risks");
  });

  it("L39c: renders cited row ids even when the stored line lacks the R# prefix", async () => {
    let prompt = "";
    const critic = {
      id: "critic",
      role: "Scorecard Critic",
      provider: "openrouter",
      modelName: "test-model",
      setSystemInstruction: vi.fn(),
      async run(p: string) {
        prompt = p;
        return JSON.stringify({
          seat: "critic",
          picks: [{ row: "R11", note: "clean" }],
          edge: 1.2,
          key_risk: "thin line",
          confidence: 0.6,
          status: "ok",
          row_risks: [{ row: "R11", key_risk: "thin line" }],
        });
      },
    };
    await runScorecardCritic({
      critic: critic as any,
      blackboard: {
        brief: "audit",
        scorecards: [
          {
            seat: "a1",
            role: "Quant Proposer",
            picks: [{ row: "R11" }],
            edge: 2,
            key_risk: "thin",
            confidence: 0.6,
            status: "ok",
          } as any,
        ],
        degraded: [],
        citedRows: [{ row: "R11", line: "ML CC(+131)" }],
        unknownRows: [],
      },
      context: new SwarmContext(),
      bypassCache: false,
    });
    expect(prompt).toContain("R11 | ML CC(+131)");
  });

  it("L39c: reuses a valid early structured critic scorecard when stage-2 output is invalid", async () => {
    let calls = 0;
    const critic = {
      id: "critic",
      role: "Scorecard Critic",
      provider: "cloudflare",
      modelName: "test-model",
      setSystemInstruction: vi.fn(),
      async run() {
        calls++;
        return '{\\"seat\\":\\"critic\\",\\"picks\\":[{\\"row\\":\\"R12\\"}]}';
      },
    };
    const context = new SwarmContext();
    const blackboard: any = {
      brief: "audit",
      scorecards: [
        {
          seat: "a2",
          role: "Market Proposer",
          picks: [{ row: "R12" }],
          edge: 2,
          key_risk: "thin",
          confidence: 0.6,
          status: "ok",
        },
        {
          seat: "critic",
          role: "Risk Critic",
          picks: [{ row: "R12", note: "clean play" }],
          edge: 1.5,
          key_risk: "late scratch",
          confidence: 0.6,
          status: "ok",
        },
      ],
      degraded: [],
      citedRows: [{ row: "R12", line: "R12 | Home @ Away" }],
      unknownRows: [],
    };
    const entry = await runScorecardCritic({
      critic: critic as any,
      blackboard,
      context,
      bypassCache: false,
    });
    expect(calls).toBe(2);
    expect(entry).toMatchObject({ status: "ok", picks: [{ row: "R12" }] });
    expect((entry as any).unstructured).toBeFalsy();
    expect((entry as any).row_risks).toEqual([{ row: "R12", key_risk: "late scratch" }]);
    expect(getDegraded(context)).not.toContain("critic");
    expect(blackboard.scorecards.map((sc: any) => sc.seat)).toEqual(["a2"]);
    expect(context.events.some((e: any) => e.action === "Critic Scorecard Reused from Early Pass")).toBe(true);
  });

  it("keeps critic degraded state and early entry when the stage-2 scorecard is invalid", async () => {
    const critic = {
      id: "critic",
      role: "Scorecard Critic",
      provider: "openrouter",
      modelName: "test-model",
      setSystemInstruction: vi.fn(),
      async run() {
        return "Vetoed leg 1: the home side is too risky. NO BET.";
      },
    };
    const context = new SwarmContext();
    recordDegraded(context, "critic");
    const blackboard: any = {
      brief: "test",
      scorecards: [
        {
          seat: "critic",
          role: "Scorecard Critic",
          unstructured: true,
          text: "Vetoed leg 1: the home side is too risky. NO BET.",
        },
      ],
      degraded: ["critic"],
      citedRows: [],
      unknownRows: [],
    };

    const entry = await runScorecardCritic({
      critic: critic as any,
      blackboard,
      context,
      bypassCache: false,
    });

    expect(entry).toMatchObject({ seat: "critic", unstructured: true });
    expect(getDegraded(context)).toContain("critic");
    expect(blackboard.degraded).toContain("critic");
    expect(blackboard.scorecards.some((sc: any) => sc.seat === "critic")).toBe(true);
  });
});
