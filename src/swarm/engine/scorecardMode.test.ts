import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";
import {
  renderScorecardManagerPrompt,
  SCORECARD_CONSENSUS_PROMPT_MAX_CHARS,
} from "./scorecardManager.ts";
import { renderCriticPrompt } from "./scorecardCritic.ts";
import { DEFAULT_SEAT_MAX_OUTPUT_TOKENS } from "../capabilityRegistry.ts";

const SENTINEL = "SENTINEL-ROW-ZZZ";
const HEADER = "id|event|pick|mkt|line|odds|fairP|modelP|ev";
const ROWS = Array.from({ length: 60 }, (_, k) => {
  const id = `R${k + 1}`;
  if (id === "R39")
    return `R39|${SENTINEL} @ NOWHERE 10-16 20:00|X|ml|-|+100|0.500|0.500|0.0`;
  return `${id}|Team${k} @ Team${k + 100} 10-16 19:${String(k % 60).padStart(2, "0")}|Team${k}|ml|-|-110|0.512|0.530|1.${k % 10}`;
});
const DATA = [
  "Board legend: id=row id, mkt=market, fairP=no-vig probability",
  HEADER,
  ...ROWS,
].join("\n");

const calls: Record<string, { prompts: string[]; configs: any[] }> = {};
function track(name: string, prompt: string, config: any) {
  calls[name] ||= { prompts: [], configs: [] };
  calls[name].prompts.push(prompt);
  calls[name].configs.push(config);
}

const GOOD_CARD = {
  seat: "whatever",
  picks: [{ row: "R3", note: "price moved 12c" }, { row: "R7" }],
  parlay: { rows: ["R3", "R12"], targetFit: "in" },
  edge: 2.5,
  key_risk: "Bullpen usage last 3 days",
  confidence: 0.6,
  status: "ok",
};

const MANAGER = {
  id: "manager",
  role: "Manager Node",
  provider: "sc-manager-mock",
  apiKey: "k",
  model: "m",
};
const GOOD = {
  id: "good",
  role: "Line Analyst",
  provider: "sc-good-mock",
  apiKey: "k",
  model: "m",
};
const BAD = {
  id: "bad",
  role: "Rambling Analyst",
  provider: "sc-bad-mock",
  apiKey: "k",
  model: "m",
};
const CRITIC = {
  id: "critic",
  role: "Scorecard Critic",
  provider: "sc-critic-mock",
  apiKey: "k",
  model: "m",
};

const run = (
  appId: string,
  extra: Record<string, any> = {},
  scorecardMode = true,
  stages: any[] = [],
) =>
  executeSwarmWorkflow({
    task: "Build a 3-leg parlay from the board (target +600)",
    data: DATA,
    forceFullSwarm: true,
    bypassCache: true,
    enableDeepAnalysis: false,
    scorecardMode,
    onStage: (s: any) => stages.push(s),
    settings: {
      appId,
      agents: [MANAGER, GOOD, BAD],
      disableFallback: true,
      ...extra,
    },
  } as any);

describe("R2 scorecard mode end-to-end (executeSwarmWorkflow)", () => {
  beforeEach(() => {
    for (const k of Object.keys(calls)) delete calls[k];
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    ProviderRegistry.register({
      providerName: "sc-good-mock",
      async call(o: any) {
        track("good", o.prompt, o.config);
        if (o.prompt.includes("OUTPUT FORMAT (scorecard mode"))
          return JSON.stringify(GOOD_CARD);
        return JSON.stringify({
          insights: ["classic insight"],
          anomalies: [],
          summary: "classic summary",
        });
      },
    } as any);
    ProviderRegistry.register({
      providerName: "sc-bad-mock",
      async call(o: any) {
        track("bad", o.prompt, o.config);
        return JSON.stringify({
          thoughts: "I like the Yankees a lot because ".repeat(40),
        });
      },
    } as any);
    ProviderRegistry.register({
      providerName: "sc-critic-mock",
      async call(o: any) {
        track("critic", o.prompt, o.config);
        return JSON.stringify({
          ...GOOD_CARD,
          row_risks: [
            { row: "R3", key_risk: "line is stale" },
            { row: "R12", key_risk: "weather" },
          ],
        });
      },
    } as any);
    ProviderRegistry.register({
      providerName: "sc-manager-mock",
      async call(o: any) {
        track("manager", o.prompt, o.config);
        return JSON.stringify({
          ui_title: "Parlay",
          summary: "Legs R3 + R7 + R12.",
          components: [],
        });
      },
    } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
  });

  it('analysts end with the schema + "JSON only" with no invented 800-token cap; the blackboard comes back with citedRows', async () => {
    const stages: any[] = [];
    const result: any = await run("r2-e2e-basic", {}, true, stages);

    const goodPrompt = calls.good?.prompts[0];
    expect(goodPrompt?.trimEnd().endsWith("JSON only.")).toBe(true);
    expect(calls.good?.configs[0].maxTokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(calls.good?.configs[0].maxTokensCap).toBeUndefined();

    const bb = result.blackboard;
    expect(bb).toBeTruthy();
    expect(bb.brief).toContain("3-leg parlay");
    expect(bb.scorecards.find((s: any) => s.seat === "good")).toMatchObject({
      seat: "good",
      edge: 2.5,
    });
    expect(bb.scorecards.find((s: any) => s.seat === "bad")).toMatchObject({
      unstructured: true,
    });
    expect(bb.citedRows.map((r: any) => r.row)).toEqual(["R3", "R7", "R12"]);
    expect(bb.citedRows[0].line).toBe(ROWS[2]);
    expect(bb.header).toBe(HEADER);

    // The bad seat got exactly one repair, then became unstructured + degraded (run is still complete).
    expect(calls.bad?.prompts.length).toBe(2);
    expect(result.degraded).toContain("bad");
    expect(bb.degraded).toContain("bad");
    expect(result.status).toBe("complete");

    // One swarm_stage 'scorecard' frame per seat.
    const frames = stages.filter((s) => s.stage === "scorecard");
    expect(frames.map((f) => f.seat).sort()).toEqual(["bad", "good"]);
    expect(frames.find((f) => f.seat === "good").scorecard.picks.length).toBe(
      2,
    );
  });

  it("the manager gets the full board plus cited rows", async () => {
    const result: any = await run("r2-e2e-manager");
    const managerPrompt = calls.manager?.prompts[0];
    expect(managerPrompt).toContain(SENTINEL);
    expect(managerPrompt).toContain(ROWS[49]); // an uncited row is still on the board
    expect(managerPrompt).toContain(ROWS[2]); // R3, cited
    expect(managerPrompt).toContain(HEADER);
    expect(managerPrompt).toContain("row id");
    for (const row of ROWS) expect(managerPrompt).toContain(row);
    expect(managerPrompt).not.toContain("Analyst Reports:");
    expect(result.finalAnalysis.ui_title).toBe("Parlay");
    expect(managerPrompt).toBe(renderScorecardManagerPrompt(result.blackboard));
  });

  it("deep analysis: the critic sees the full board + brief + scorecards and its scorecard reaches the manager", async () => {
    const stages: any[] = [];
    const result: any = await executeSwarmWorkflow({
      task: "Build a 3-leg parlay from the board (target +600)",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      onStage: (s: any) => stages.push(s),
      settings: {
        appId: "r2-e2e-critic",
        agents: [MANAGER, GOOD],
        critic: CRITIC,
        disableFallback: true,
      },
    } as any);
    const criticPrompt = calls.critic?.prompts[0];
    expect(criticPrompt).toContain(SENTINEL);
    expect(criticPrompt).toContain(ROWS[11]); // R12 (parlay leg)
    for (const row of ROWS) expect(criticPrompt).toContain(row);
    expect(criticPrompt?.trimEnd().endsWith("JSON only.")).toBe(true);
    expect(result.blackboard.critic.row_risks.map((r: any) => r.row)).toEqual([
      "R3",
      "R12",
    ]);
    expect(calls.manager?.prompts[0]).toContain("line is stale");
    expect(calls.manager?.prompts.length).toBe(1); // no verification loop in scorecard mode
    expect(criticPrompt).toBe(
      renderCriticPrompt({ ...result.blackboard, critic: undefined }),
    );
    expect(stages.some((s) => s.stage === "critic_scorecard")).toBe(true);
  });

  it("a dead manager still returns the PS1 partial answer, with the blackboard", async () => {
    ProviderRegistry.register({
      providerName: "sc-manager-mock",
      async call() {
        throw new Error("Mock API Error (400): manager down");
      },
    } as any);
    const result: any = await run("r2-e2e-partial");
    expect(result.status).toBe("partial");
    expect(result.finalAnalysis.partial).toBe(true);
    expect(result.blackboard.degraded).toEqual(
      expect.arrayContaining(["bad", "manager"]),
    );
  });

  it("requests without scorecardMode are unchanged (classic prompts, no blackboard)", async () => {
    const stages: any[] = [];
    const result: any = await run("r2-e2e-classic", {}, false, stages);
    expect(result.blackboard).toBeUndefined();
    expect(calls.good?.prompts[0]).toEqual(expect.any(String));
    expect(calls.good?.prompts[0]).not.toContain(
      "OUTPUT FORMAT (scorecard mode",
    );
    expect(calls.good?.configs[0].maxTokensCap).toBeUndefined();
    expect(calls.manager?.prompts[0]).toContain("Analyst Reports:");
    expect(stages.some((s) => s.stage === "scorecard")).toBe(false);
  });

  it("morning_judge runs ignore scorecardMode", async () => {
    const result: any = await run(
      "r2-e2e-morning",
      { responseSchema: "morning_judge" },
      true,
    );
    expect(result.blackboard).toBeUndefined();
    expect(calls.good?.prompts[0]).toEqual(expect.any(String));
    expect(calls.good?.prompts[0]).not.toContain(
      "OUTPUT FORMAT (scorecard mode",
    );
  });

  it("L78: scorecard win_probability populates consensus ensemble and verdict_v1 picks end to end", async () => {
    vi.stubEnv("SWARM_VERDICT_V1", "1");
    const board = "event_id=nba-401910118 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | sp -2.5 | ml -150/+130 | tot 137.5 | rows=R1:SPR CH -2.5(-110),R2:SPR LC +2.5(-110),R3:ML CH(-150),R4:ML LC(+130)";
    const a1Card = {
      seat: "a1",
      picks: [{ row: "R1", note: "home spread", win_probability: 0.675 }],
      parlay: { rows: ["R1", "R2"], targetFit: "in" },
      edge: 2.1,
      key_risk: "late injury",
      confidence: 0.71,
      status: "ok",
    };
    const a2Card = {
      seat: "a2",
      picks: [{ row: "R2", note: "away dog", win_probability: 0.68 }],
      parlay: { rows: ["R1", "R2"], targetFit: "in" },
      edge: 1.8,
      key_risk: "line move",
      confidence: 0.72,
      status: "ok",
    };
    const managerResult = {
      ui_title: "Parlay",
      summary: "Legs R1 + R2.",
      picks: [
        { row: "R1", side: "home", market: "spread", line: -2.5, eventId: "nba-401910118" },
        { row: "R2", side: "away", market: "spread", line: 2.5, eventId: "nba-401910118" },
      ],
      wageringPass: false,
      criticApproved: true,
      pass: false,
      components: [],
    };
    ProviderRegistry.register({
      providerName: "l78-a1-mock",
      async call() {
        return JSON.stringify(a1Card);
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l78-a2-mock",
      async call() {
        return JSON.stringify(a2Card);
      },
    } as any);
    let managerPrompt = "";
    ProviderRegistry.register({
      providerName: "l78-manager-mock",
      async call(o: any) {
        managerPrompt = String(o?.prompt ?? "");
        return JSON.stringify(managerResult);
      },
    } as any);

    const result: any = await executeSwarmWorkflow({
      task: "Build a 2-leg parlay using only the slate rows.",
      data: board,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: false,
      scorecardMode: true,
      domain: "nba",
      settings: {
        appId: "l78-e2e",
        disableFallback: true,
        agents: [
          { id: "a1", role: "Quant Proposer", provider: "l78-a1-mock", apiKey: "k", model: "m" },
          { id: "a2", role: "Market Proposer", provider: "l78-a2-mock", apiKey: "k", model: "m" },
          { id: "manager", role: "Manager Node", provider: "l78-manager-mock", apiKey: "k", model: "m" },
        ],
      },
    } as any);

    const consensus: any = result.consensus;
    expect(consensus.perRowEnsemble.rows["nba-401910118::R1"]).toMatchObject({
      side: "home",
      eventId: "nba-401910118",
    });
    expect(consensus.perRowEnsemble.rows["nba-401910118::R2"]).toMatchObject({
      side: "away",
      eventId: "nba-401910118",
    });
    expect(
      consensus.calibratedEnsemble.seatWeights.every(
        (seat: any) => typeof seat.rawProbability === "number",
      ),
    ).toBe(true);
    expect(result.finalAnalysis.verdict_v1).toBeTruthy();
    const picks = result.finalAnalysis.verdict_v1.picks;
    expect(picks).toHaveLength(2);
    expect(picks[0]).toMatchObject({ row: "R1", ensembleSide: "home" });
    expect(typeof picks[0].ensembleProb).toBe("number");
    expect(picks[0].seatVotes.length).toBeGreaterThan(0);
    expect(picks[1]).toMatchObject({ row: "R2", ensembleSide: "away" });
    expect(typeof picks[1].ensembleProb).toBe("number");
    expect(picks[1].seatVotes.length).toBeGreaterThan(0);

    expect(managerPrompt).toContain("[Cross-Analyst Consensus & Arbitration");
    expect(managerPrompt).toContain("Brier-Calibrated Log-Odds Ensemble (per event/row)");
    expect(managerPrompt).toContain(
      "nba-401910118::R1: Pooled Probability=67.5% (HOME), Home=67.5%, Away=32.5%",
    );
    expect(managerPrompt).toContain(
      "nba-401910118::R2: Pooled Probability=68.0% (AWAY), Home=32.0%, Away=68.0%",
    );
    expect(managerPrompt).toContain("95% Credible Band");
    expect(managerPrompt).toContain("Board (cite these row ids, header first):");
  });
});

describe("L78 scorecard manager consensus prompt", () => {
  const baseBlackboard = () => ({
    brief: "Find a 2-leg parlay",
    scorecards: [],
    degraded: [],
    citedRows: [{ row: "R1", line: "R1 | Home ML" }],
    unknownRows: [],
    board: "id|pick\nR1|Home ML",
  }) as any;

  const consensusDigest = (): any => ({
    totalAnalysts: 2,
    consensusScore: 0.85,
    evidenceWeightedScore: 0.9,
    agreementLevel: "strong",
    majorityFindings: [],
    dissentingOpinions: [],
    unanimousFindings: [],
    confidenceScore: 0.88,
    summaryText: "ok",
    perRowEnsemble: {
      rows: {
        "nba-1::R1": {
          eventId: "nba-1",
          rowId: "R1",
          side: "home",
          canonicalSide: "home",
          ensembleProb: 0.65,
          homeProbability: 0.65,
          awayProbability: 0.35,
          ci95: [0.5, 0.8],
          sampleSize: 2,
          seatVotes: [],
        },
      },
    },
  });

  it("renders the consensus block when consensus exists and omits it when absent", () => {
    const withoutConsensus = renderScorecardManagerPrompt(baseBlackboard());
    expect(withoutConsensus).not.toContain("[Cross-Analyst Consensus");

    const withConsensus = renderScorecardManagerPrompt({
      ...baseBlackboard(),
      consensus: consensusDigest(),
    });
    expect(withConsensus).toContain("[Cross-Analyst Consensus & Arbitration");
    expect(withConsensus).toContain("Brier-Calibrated Log-Odds Ensemble (per event/row)");
    expect(withConsensus).toContain(
      "nba-1::R1: Pooled Probability=65.0% (HOME), Home=65.0%, Away=35.0% (95% Credible Band: [50.0%, 80.0%], Seats: 2)",
    );
    expect(withConsensus).toContain("Board (cite these row ids, header first):");
  });

  it("caps the consensus block to keep the scorecard manager prompt budget bounded", () => {
    const base = baseBlackboard();
    const hugeConsensus = {
      ...consensusDigest(),
      unanimousFindings: Array.from({ length: 6 }, (_, i) => `Finding ${i} ${"detail ".repeat(180)}`),
      majorityFindings: Array.from({ length: 6 }, (_, i) => `Majority ${i} ${"detail ".repeat(180)}`),
    };
    const withoutConsensus = renderScorecardManagerPrompt(base);
    const withHugeConsensus = renderScorecardManagerPrompt({
      ...base,
      consensus: hugeConsensus,
    });
    expect(withHugeConsensus.length - withoutConsensus.length).toBeLessThanOrEqual(
      SCORECARD_CONSENSUS_PROMPT_MAX_CHARS + 2,
    );
    expect(withHugeConsensus).toContain("Pooled Probability=65.0%");
    expect(withHugeConsensus).toContain(
      "consensus details trimmed for scorecard manager prompt budget",
    );
    expect(withHugeConsensus).toContain("Board (cite these row ids, header first):");
  });
});
