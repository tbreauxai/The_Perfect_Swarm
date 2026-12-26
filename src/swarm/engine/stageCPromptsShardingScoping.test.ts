import { describe, it, expect } from "vitest";
import {
  annotateRowsWithVigFreeMarketProbability,
  formatCompactDossierRows,
  getVigFreeMarketProbabilitiesByRow,
  partitionSlatePreGate,
} from "./unifiedDossier.ts";
import {
  buildFullBoardEntries,
  formatFullBoardCompactText,
  planFullSlatePages,
} from "../promptFitPolicy.ts";
import { buildCriticLegScope } from "./criticLegScope.ts";
import { scopeManagerBlackboardToProposedGames } from "./scorecardManager.ts";
import {
  renderScorecardInstruction,
  scorecardToAnalystReport,
  validateScorecard,
} from "./scorecard.ts";
import { renderCriticPrompt } from "./scorecardCritic.ts";
import { guardManagerResponse } from "../parser/managerGuards.ts";
import { resolveSeatThinkingLevel } from "../seatOutputBudget.ts";
import { createAnalystExecutor } from "./analystExecution.ts";
import { SwarmContext } from "../context.ts";
import { ToolRegistry } from "../tools/index.ts";

function makeBoards(count: number): { headers: any[]; entries: any[] } {
  const headers = Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return {
      eventId: `E${n}`,
      sport: "NBA",
      away: `Away ${n}`,
      home: `Home ${n}`,
      options: [
        { id: `R${2 * i + 1}`, text: `ML Away ${n} (+150)` },
        { id: `R${2 * i + 2}`, text: `ML Home ${n} (-180)` },
      ],
    };
  });
  return { headers, entries: buildFullBoardEntries(headers as any, []) as any[] };
}

describe("Stage C sharding and leg scoping", () => {
  it("20-game board plans shards of 10 or fewer games", () => {
    const { headers, entries } = makeBoards(20);
    const plan = planFullSlatePages({
      headers: headers as any,
      entries: entries as any,
      systemInstruction: "system",
      maxPromptChars: 50000,
      maxPages: 4,
      maxGamesPerPage: 10,
      headerOptionsLimit: 0,
      composePrompt: ({ headersText, dossierText, index, total }) =>
        `Part ${index + 1}/${total}\n${headersText}\n${dossierText}`,
    });
    expect(plan).not.toBeNull();
    expect(plan!.pages.length).toBeGreaterThanOrEqual(2);
    expect(plan!.pages.every((p) => p.eventIds.length <= 10)).toBe(true);
    expect(plan!.pages.flatMap((p) => p.eventIds)).toHaveLength(20);
  });

  it("critic and manager scope to games with a1/a2 proposed R# rows", () => {
    const { headers, entries } = makeBoards(20);
    const board = formatFullBoardCompactText(headers as any, entries as any);
    const blackboard: any = {
      brief: "Build a 2-leg parlay",
      board,
      boardHeaders: headers,
      boardEntries: entries,
      scorecards: [
        {
          seat: "a1",
          picks: [{ row: "R1", win_probability: 0.6, note: "home edge" }],
          status: "ok",
          key_risk: "injury",
          confidence: 0.6,
        },
        {
          seat: "a2",
          picks: [{ row: "R3", win_probability: 0.58, note: "away value" }],
          status: "ok",
          key_risk: "line move",
          confidence: 0.58,
        },
      ],
      citedRows: [
        { row: "R1", text: "ML Away 1 (+150)" },
        { row: "R3", text: "ML Away 2 (+150)" },
        { row: "R5", text: "ML Away 3 (+150)" },
      ],
    };
    const criticScope = buildCriticLegScope(blackboard, headers as any, entries as any, {
      useTopPassAuditFallback: true,
    });
    expect(criticScope.rowIds).toEqual(["R1", "R3"]);
    expect(criticScope.legs.map((leg) => leg.eventId).sort()).toEqual(["E1", "E2"]);
    expect(criticScope.legs.some((leg) => leg.eventId === "E3")).toBe(false);

    const managerScope = scopeManagerBlackboardToProposedGames(blackboard);
    expect(managerScope.scoped).toBe(true);
    expect(managerScope.scopedGameCount).toBe(2);
    expect(managerScope.boardGameCount).toBe(20);
    expect(managerScope.blackboard.board).toContain("Away 1");
    expect(managerScope.blackboard.board).toContain("Away 2");
    expect(managerScope.blackboard.board).not.toContain("Away 3");
    expect(managerScope.blackboard.citedRows.map((r: any) => r.row)).toEqual(["R1", "R3"]);
  });

  it("double no_play falls back to the top-4 pass-audit games", () => {
    const { headers, entries } = makeBoards(20);
    const blackboard: any = {
      brief: "Build a parlay",
      board: formatFullBoardCompactText(headers as any, entries as any),
      boardHeaders: headers,
      boardEntries: entries,
      scorecards: [
        { seat: "a1", picks: [], status: "no_play", key_risk: "none", confidence: 0.2 },
        { seat: "a2", picks: [], status: "no_play", key_risk: "none", confidence: 0.2 },
      ],
      citedRows: [],
    };
    const scope = buildCriticLegScope(blackboard, headers as any, entries as any, {
      useTopPassAuditFallback: true,
    });
    expect(scope.rowIds.length).toBeGreaterThan(0);
    expect(new Set(scope.legs.map((leg) => leg.eventId)).size).toBeLessThanOrEqual(4);
  });
});

describe("Stage C vig-free market probability", () => {
  it("emits vig-free mkt=XX.X% per priced row and sums to 100% for a pair", () => {
    const header: any = {
      eventId: "E1",
      sport: "NBA",
      away: "Away",
      home: "Home",
      options: [
        { id: "R1", text: "ML Home (-200)" },
        { id: "R2", text: "ML Away (+170)" },
      ],
    };
    const fair = getVigFreeMarketProbabilitiesByRow(header);
    expect(fair.get("R1")).toBeCloseTo(64.3, 1);
    expect(fair.get("R2")).toBeCloseTo(35.7, 1);
    const compact = formatCompactDossierRows(header);
    expect(compact).toContain("R1:");
    expect(compact).toContain("mkt=64.3%");
    expect(compact).toContain("mkt=35.7%");
    expect(compact).not.toContain("-200");
    const annotated = annotateRowsWithVigFreeMarketProbability(
      "R1: ML Home(-200) | R2: ML Away(+170)",
    );
    expect(annotated).toContain("mkt=64.3%");
    expect(annotated).toContain("mkt=35.7%");
  });
});

describe("Stage C pre-gate", () => {
  it("excludes disqualified games from playable model calls and emits one read-only footer line", () => {
    const good: any = {
      eventId: "GOOD",
      sport: "NBA",
      away: "Good Away",
      home: "Good Home",
      options: [
        { id: "R1", text: "ML Home (-110)" },
        { id: "R2", text: "ML Away (-110)" },
      ],
    };
    const noPrice: any = {
      eventId: "NO_PRICE",
      sport: "NBA",
      away: "NoPrice Away",
      home: "NoPrice Home",
      options: [{ id: "R3", text: "ML Home (no line)" }],
    };
    const stale: any = {
      eventId: "STALE",
      sport: "NBA",
      away: "Stale Away",
      home: "Stale Home",
      options: [
        { id: "R4", text: "ML Home (-110) stale" },
        { id: "R5", text: "ML Away (-110) stale" },
      ],
    };
    const taxed: any = {
      eventId: "TAXED",
      sport: "NBA",
      away: "Taxed Away",
      home: "Taxed Home",
      options: [
        { id: "R6", text: "ML Home (-110) price=taxed" },
        { id: "R7", text: "ML Away (-110) [QUARANTINED]" },
      ],
    };
    const gate = partitionSlatePreGate([good, noPrice, stale, taxed]);
    expect(gate.playableHeaders.map((h: any) => h.eventId)).toEqual(["GOOD"]);
    expect(gate.excludedEventIds).toEqual(["NO_PRICE", "STALE", "TAXED"]);
    expect(gate.disqualified.map((d) => d.reason)).toEqual([
      "no_priced_rows",
      "stale_only_lines",
      "all_rows_blocked_or_taxed",
    ]);
    expect(gate.footer).toMatch(/^Pre-gate footer \(read-only\):/);
    expect(gate.footer.split("\n")).toHaveLength(1);
    expect(gate.footer).toContain("NO_PRICE");
    expect(gate.footer).toContain("STALE");
    expect(gate.footer).toContain("TAXED");
  });
});

describe("Stage C pre-gate model-call exclusion", () => {
  function makeExecutor() {
    return createAnalystExecutor({
      task: "Analyze the slate",
      chunks: [],
      profile: {},
      historicalContext: "",
      targetAppId: "stage-c-test",
      context: new SwarmContext(),
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
    });
  }

  it("excludes disqualified games from model prompts and keeps playable games", async () => {
    const slate = [
      "event_id=GOOD | sport=basketball_nba | Good Away @ Good Home | commence=2026-12-26T19:00:00Z | rows=R1:ML Good Home(-110)",
      "event_id=NO_PRICE | sport=basketball_nba | Bad Away @ Bad Home | commence=2026-12-26T19:30:00Z | rows=R2:ML Bad Home(no line)",
    ].join("\n");
    const prompts: string[] = [];
    const analyst: any = {
      id: "a1",
      role: "Quant Proposer",
      provider: "openrouter",
      modelName: "mock-model",
      setSystemInstruction() {},
      async run(prompt: string) {
        prompts.push(prompt);
        return JSON.stringify({
          seat: "a1",
          picks: [{ row: "R1", win_probability: 0.6, note: "home edge" }],
        });
      },
    };
    await makeExecutor()(analyst, slate, 0);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).toContain("Good Away @ Good Home");
    expect(prompts[0]).not.toContain("Bad Away @ Bad Home");
    expect(prompts[0]).toContain("Pre-gate footer (read-only)");
    expect(prompts[0]).toContain("NO_PRICE");
  });

  it("makes zero model calls when every game is disqualified by pre-gate", async () => {
    const slate = "event_id=NO_PRICE | sport=basketball_nba | Bad Away @ Bad Home | commence=2026-12-26T19:30:00Z | rows=R2:ML Bad Home(no line)";
    const prompts: string[] = [];
    const analyst: any = {
      id: "a1",
      role: "Quant Proposer",
      provider: "openrouter",
      modelName: "mock-model",
      setSystemInstruction() {},
      async run(prompt: string) {
        prompts.push(prompt);
        return JSON.stringify({ seat: "a1", picks: [] });
      },
    };
    const result: any = await makeExecutor()(analyst, slate, 0);
    expect(prompts).toHaveLength(0);
    expect(result.scorecard.status).toBe("no_play");
    expect(result.summary).toContain("Pre-gate footer");
  });
});

describe("Stage C proposer code math and manager hydration", () => {
  it("proposer output without edge still yields code-computed edge, EV, Kelly and 3-leg combos", () => {
    const v = validateScorecard(
      JSON.stringify({
        seat: "a1",
        picks: [
          { row: "R3", win_probability: 0.6, note: "home form" },
          { row: "R7", win_probability: 0.55, note: "away value" },
          { row: "R9", win_probability: 0.5, note: "total lean" },
        ],
      }),
      "a1",
    );
    expect(v.ok).toBe(true);
    expect(v.scorecard).toBeDefined();
    expect(v.scorecard).not.toHaveProperty("edge");
    const report = scorecardToAnalystReport(
      { seat: "a1", scorecard: v.scorecard, repaired: false },
      "Quant Proposer",
      undefined,
      true,
      {
        marketByRow: new Map([
          ["R3", { fairProbability: 0.5, americanOdds: 100 }],
          ["R7", { fairProbability: 0.5, americanOdds: 100 }],
          ["R9", { fairProbability: 0.5, americanOdds: 100 }],
        ]),
      },
    );
    expect(report.codeEdge).toBe(10);
    expect(report.codeMetrics.evPct).toBe(20);
    expect(report.codeMetrics.kellyFraction).toBeCloseTo(0.2, 5);
    expect(report.candidateCombos.length).toBeGreaterThan(0);
    expect(report.candidateCombos[0].rows).toHaveLength(3);
  });

  it("guardManagerResponse hydrates components when LLM emits only data fields", () => {
    const hydrated = guardManagerResponse({
      ui_title: "Slate Synthesis",
      summary: "Bottom line: take the clean home leg.",
      picks: [{ row: "R1", side: "Home", confidence: 0.7, reason: "form edge" }],
      wageringPass: false,
      winProbability: 0.7,
      criticApproved: true,
      scorecards: [{ seat: "Risk Critic", verdict: "approve", notes: "clean" }],
    } as any);
    expect(Array.isArray(hydrated.components)).toBe(true);
    expect(hydrated.components.length).toBeGreaterThan(0);
    expect(hydrated.components.some((c: any) => c.type === "InsightList")).toBe(true);
    expect(JSON.stringify(hydrated.components)).toContain("R1");
  });
});

describe("Stage C prompts and critic thinking", () => {
  it("critic thinking stays on at medium or higher and prompts drop char counts and edge", () => {
    const level = resolveSeatThinkingLevel({}, {
      provider: "groq",
      model: "openai/gpt-oss-120b",
      seat: "critic",
      role: "Risk Critic",
    });
    const rank: Record<string, number> = { minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4 };
    expect(rank[level]!).toBeGreaterThanOrEqual(rank.medium!);
    const proposerPrompt = renderScorecardInstruction("a1");
    expect(proposerPrompt).toContain("One-pass triage");
    expect(proposerPrompt).not.toMatch(/max \d+ chars/);
    expect(proposerPrompt).not.toContain('"edge"');
    const criticPrompt = renderCriticPrompt({
      scorecards: [],
      citedRows: [],
      board: "",
      brief: "task",
    } as any);
    expect(criticPrompt).toContain("One-pass triage");
    expect(criticPrompt).not.toMatch(/max \d+ chars/);
    expect(criticPrompt).not.toContain('"edge":');
  });
});
