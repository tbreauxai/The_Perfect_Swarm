import { describe, it, expect, vi, afterEach } from "vitest";
import { AnalystScorecardSchema, CriticScorecardSchema } from "../types.ts";
import {
  isScorecardMode,
  scorecardAnalystMaxTokens,
  renderScorecardInstruction,
  renderCompactScorecardInstruction,
  validateScorecard,
  buildScorecardResponseSchema,
  runScorecardSeat,
  scorecardToAnalystReport,
  SCORECARD_UNSTRUCTURED_MAX_CHARS,
  AnomalyScorecardSchema,
  shouldDispatchFullAnalysis,
  renderAnomalyScorecardInstruction,
} from "./scorecard.ts";
import { getDegraded } from "./partialResult.ts";
import { SwarmContext } from "../context.ts";
import { Agent } from "../agent.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { GroqAdapter } from "../providers/groq.ts";
import { NvidiaAdapter } from "../providers/nvidia.ts";
import { OpenRouterAdapter } from "../providers/openrouter.ts";
import { CloudflareAdapter } from "../providers/cloudflare.ts";
import { CohereAdapter } from "../providers/cohere.ts";
import { buildGeminiRequestConfig } from "../providers/gemini.ts";

const VALID = {
  seat: "a1",
  picks: [{ row: "R12", note: "steam toward the home side" }, { row: "R40" }],
  parlay: { rows: ["R12", "R40"], targetFit: "near" },
  edge: 3.4,
  key_risk: "Starter is a late scratch risk",
  confidence: 0.61,
  status: "ok",
};

function fakeAgent(replies: Array<unknown | Error>) {
  const prompts: string[] = [];
  const configs: any[] = [];
  let i = 0;
  return {
    prompts,
    configs,
    agent: {
      role: "Test Analyst",
      provider: "fake-mock",
      modelName: "fake-model",
      async run(prompt: string, _ctx: any, config: any) {
        prompts.push(prompt);
        configs.push(config);
        const r = replies[Math.min(i++, replies.length - 1)];
        if (r instanceof Error) throw r;
        return r;
      },
    } as any,
  };
}

describe("renderCompactScorecardInstruction", () => {
  it("Stage C v2 compact proposer contract omits char counts and asks only for row/win_probability/note", () => {
    const out = renderCompactScorecardInstruction("a1", true);
    expect(out).not.toContain('"120c"');
    expect(out).not.toMatch(/max \d+ chars/);
    expect(out).toContain('{"seat":"a1","picks":[{"row":"R1","win_probability":0.62,"note":"one brief phrase"}]}');
    expect(out).toContain('One-pass triage');
  });
});

describe("R2-S1 AnalystScorecard schema", () => {
  it("accepts a valid scorecard and a no_play scorecard", () => {
    expect(AnalystScorecardSchema.safeParse(VALID).success).toBe(true);
    expect(
      AnalystScorecardSchema.safeParse({
        seat: "s",
        picks: [],
        edge: 0,
        key_risk: "",
        confidence: 0,
        status: "no_play",
      }).success,
    ).toBe(true);
  });

  it("rejects > 8 picks, a note > 60 chars, a bad row id, confidence > 1, a bad status and a string edge", () => {
    const nine = Array.from({ length: 9 }, (_, k) => ({ row: `R${k + 1}` }));
    expect(
      AnalystScorecardSchema.safeParse({ ...VALID, picks: nine }).success,
    ).toBe(false);
    expect(
      AnalystScorecardSchema.safeParse({
        ...VALID,
        picks: [{ row: "R1", note: "x".repeat(61) }],
      }).success,
    ).toBe(false);
    expect(
      AnalystScorecardSchema.safeParse({
        ...VALID,
        picks: [{ row: "Yankees ML" }],
      }).success,
    ).toBe(false);
    expect(
      AnalystScorecardSchema.safeParse({ ...VALID, confidence: 1.2 }).success,
    ).toBe(false);
    expect(
      AnalystScorecardSchema.safeParse({ ...VALID, status: "maybe" }).success,
    ).toBe(false);
    expect(
      AnalystScorecardSchema.safeParse({ ...VALID, edge: "3.4%" }).success,
    ).toBe(false);
    expect(
      AnalystScorecardSchema.safeParse({ ...VALID, key_risk: "k".repeat(121) })
        .success,
    ).toBe(false);
  });

  it("critic scorecard = analyst scorecard + row_risks (max 30)", () => {
    expect(
      CriticScorecardSchema.safeParse({
        ...VALID,
        seat: "critic",
        row_risks: [{ row: "R12", key_risk: "thin line" }],
      }).success,
    ).toBe(true);
    const tooMany = Array.from({ length: 31 }, (_, k) => ({
      row: `R${k + 1}`,
      key_risk: "r",
    }));
    expect(
      CriticScorecardSchema.safeParse({ ...VALID, row_risks: tooMany }).success,
    ).toBe(false);
  });

  it("scorecardMode is opt-in and never applies to morning_judge; analyst maxTokens has no invented default", () => {
    expect(isScorecardMode({}, {})).toBe(false);
    expect(isScorecardMode({ scorecardMode: true }, {})).toBe(true);
    expect(isScorecardMode({}, { scorecardMode: true } as any)).toBe(true);
    expect(
      isScorecardMode({ scorecardMode: true }, {
        responseSchema: "morning_judge",
      } as any),
    ).toBe(false);
    expect(scorecardAnalystMaxTokens(undefined)).toBeUndefined();
    expect(
      scorecardAnalystMaxTokens({ scorecardAnalystMaxTokens: 450 } as any),
    ).toBe(450);
  });

  it('the instruction ends with "JSON only." and names the seat', () => {
    const text = renderScorecardInstruction("seat-x");
    expect(text.trimEnd().endsWith("JSON only.")).toBe(true);
    expect(text).toContain('"seat":"seat-x"');
  });

  it('defaults scorecardMode to true for routine batch and anomaly detection workflows', () => {
    expect(isScorecardMode({ workflow: 'anomaly' }, {})).toBe(true);
    expect(isScorecardMode({ task: 'routine batch triage' }, {})).toBe(true);
    expect(isScorecardMode({ anomalyDetection: true }, {})).toBe(true);
    expect(isScorecardMode({ workflow: 'general' }, {})).toBe(false);
  });

  it('evaluates compact anomaly scorecards and gates full analysis workflow dispatch', () => {
    const benignScorecard = { risk_score: 0.05, anomaly: false };
    const validatedBenign = AnomalyScorecardSchema.parse(benignScorecard);
    expect(shouldDispatchFullAnalysis(validatedBenign, 0.5)).toBe(false);

    // Negative/benign JSON output should be extremely compact (< 50 tokens)
    const benignJson = JSON.stringify(benignScorecard);
    expect(benignJson.length).toBeLessThan(50);

    const alertScorecard = { risk_score: 0.85, anomaly: true, reason: 'Memory exhaustion spike' };
    const validatedAlert = AnomalyScorecardSchema.parse(alertScorecard);
    expect(shouldDispatchFullAnalysis(validatedAlert, 0.5)).toBe(true);

    const instruction = renderAnomalyScorecardInstruction();
    expect(instruction).toContain('"risk_score"');
    expect(instruction).toContain('"anomaly"');
  });
});

describe("R2-S2 validation and repair", () => {
  it("validateScorecard uses parseJsonSafe (fenced JSON) and code owns the seat id", () => {
    const fence = "`".repeat(3);
    const v = validateScorecard(
      `${fence}json\n${JSON.stringify({ ...VALID, seat: "model-made-this-up" })}\n${fence}`,
      "a1",
    );
    expect(v.ok).toBe(true);
    expect((v.scorecard as any).seat).toBe("a1");
  });

  it("a valid first reply needs no repair", async () => {
    const f = fakeAgent([VALID]);
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: f.agent,
      seat: "a1",
      prompt: "P",
      context: ctx,
      runConfig: { maxTokens: 800 },
    });
    expect(r.scorecard?.picks.length).toBe(2);
    expect(r.repaired).toBe(false);
    expect(f.prompts.length).toBe(1);
    expect(getDegraded(ctx)).toEqual([]);
  });

  it("an invalid reply gets exactly one repair on the same seat, with the validation error", async () => {
    const f = fakeAgent([{ ...VALID, confidence: -1 }, VALID]);
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: f.agent,
      seat: "a1",
      prompt: "P",
      context: ctx,
      runConfig: { maxTokens: 800 },
    });
    expect(r.repaired).toBe(true);
    expect(r.scorecard?.confidence).toBe(0.61);
    expect(f.prompts.length).toBe(2);
    expect(f.prompts[1]).toContain("confidence");
    expect(f.configs[1].bypassCache).toBe(true);
    expect(f.configs[1].maxTokens).toBe(800);
    expect(getDegraded(ctx)).toEqual([]);
  });

  it("L85: Cohere-style malformed parlay retries with schema and returns valid parlay", async () => {
    const malformed = JSON.stringify({
      ...VALID,
      parlay: { targetFit: "in|near|none" },
    });
    const corrected = JSON.stringify({
      ...VALID,
      parlay: { rows: ["R12", "R40"], targetFit: "in" },
    });
    const f = fakeAgent([malformed, corrected]);
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: f.agent,
      seat: "a1",
      prompt: "P",
      context: ctx,
      runConfig: { responseMimeType: "application/json", maxTokens: 800 },
    });
    expect(r.repaired).toBe(true);
    expect(r.scorecard?.parlay).toEqual({ rows: ["R12", "R40"], targetFit: "in" });
    expect(f.prompts.length).toBe(2);
    expect(f.prompts[1]).toContain("parlay");
    expect(f.prompts[1]).toContain("targetFit");
    expect(f.configs[0].responseJsonSchema.properties.parlay.required).toEqual(["rows", "targetFit"]);
    expect(f.configs[1].responseJsonSchema.properties.parlay.properties.targetFit.enum).toEqual(["in", "near", "none"]);
    expect(getDegraded(ctx)).toEqual([]);
  });

  it("L85: scorecard JSON schema is Cohere-compatible and requires parlay rows and targetFit", () => {
    const schema = buildScorecardResponseSchema(AnalystScorecardSchema, false);
    expect(schema.type).toBe("object");
    expect(schema.properties.parlay.required).toEqual(["rows", "targetFit"]);
    expect(schema.properties.parlay.properties.targetFit.enum).toEqual(["in", "near", "none"]);
    expect(schema.required).toEqual(expect.arrayContaining(["seat", "picks", "key_risk", "confidence", "status"]));
    const serialized = JSON.stringify(schema);
    for (const key of [
      "$schema",
      "anyOf",
      "allOf",
      "oneOf",
      "not",
      "minItems",
      "maxItems",
      "minLength",
      "maxLength",
      "minimum",
      "maximum",
      "pattern",
    ]) {
      expect(serialized).not.toContain(`\"${key}\"`);
    }
    const assertEveryObjectHasRequired = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (node.type === "object") {
        expect(Array.isArray(node.required) && node.required.length > 0).toBe(true);
      }
      for (const value of Object.values(node)) assertEveryObjectHasRequired(value);
    };
    assertEveryObjectHasRequired(schema);
  });

  it("L93: every object node in the scorecard response schema sets additionalProperties:false", () => {
    const schemas = [
      buildScorecardResponseSchema(AnalystScorecardSchema, false),
      buildScorecardResponseSchema(AnalystScorecardSchema, true),
      buildScorecardResponseSchema(CriticScorecardSchema, false),
      buildScorecardResponseSchema(CriticScorecardSchema, true),
      buildScorecardResponseSchema(AnalystScorecardSchema, false, { includeLimits: true }),
      buildScorecardResponseSchema(CriticScorecardSchema, false, { includeLimits: true }),
    ];
    const objectNodes: Array<{ path: string; node: any }> = [];
    const walk = (node: any, path: string) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((value, index) => walk(value, `${path}[${index}]`));
        return;
      }
      if (node.type === "object") objectNodes.push({ path, node });
      for (const [key, value] of Object.entries(node)) {
        walk(value, path ? `${path}.${key}` : key);
      }
    };
    for (const [index, schema] of schemas.entries()) {
      objectNodes.length = 0;
      walk(schema, `schema[${index}]`);
      expect(objectNodes.length).toBeGreaterThan(0);
      for (const { path, node } of objectNodes) {
        expect(node.additionalProperties, path).toBe(false);
      }
    }
    const analyst = schemas[0]!;
    expect(analyst.properties.picks.items.additionalProperties).toBe(false);
    expect(analyst.properties.parlay.additionalProperties).toBe(false);
    const critic = schemas[2]!;
    expect(critic.properties.row_risks.items.additionalProperties).toBe(false);
  });

  it("Groq strict schema lists every property in required on every object node", () => {
    const schemas = [
      buildScorecardResponseSchema(AnalystScorecardSchema, false),
      buildScorecardResponseSchema(AnalystScorecardSchema, true),
      buildScorecardResponseSchema(CriticScorecardSchema, false),
      buildScorecardResponseSchema(CriticScorecardSchema, true),
      buildScorecardResponseSchema(AnalystScorecardSchema, false, { includeLimits: true }),
      buildScorecardResponseSchema(AnalystScorecardSchema, true, { includeLimits: true }),
      buildScorecardResponseSchema(CriticScorecardSchema, false, { includeLimits: true }),
      buildScorecardResponseSchema(CriticScorecardSchema, true, { includeLimits: true }),
    ];
    const walk = (node: any, path: string) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((value, index) => walk(value, `${path}[${index}]`));
        return;
      }
      if (node.type === "object") {
        expect(Array.isArray(node.required), path).toBe(true);
        expect([...node.required].sort(), path).toEqual(Object.keys(node.properties).sort());
      }
      for (const [key, value] of Object.entries(node)) walk(value, path ? `${path}.${key}` : key);
    };
    for (const [index, schema] of schemas.entries()) walk(schema, `schema[${index}]`);
    const analyst = schemas[1]!;
    expect(analyst.properties.picks.items.required).toEqual(expect.arrayContaining(["row", "note", "win_probability"]));
    expect(analyst.required).toEqual(expect.arrayContaining(["seat", "picks", "parlay", "win_probability", "status"]));
    expect(buildScorecardResponseSchema(AnalystScorecardSchema, false).properties.picks.items.required).toEqual(["row", "note", "win_probability"]);
  });

  it("still invalid after the repair -> unstructured (<= 600 chars) and the seat is degraded, never throws", async () => {
    const long = { essay: "x".repeat(2000) };
    const f = fakeAgent([long, long]);
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: f.agent,
      seat: "a1",
      prompt: "P",
      context: ctx,
      runConfig: {},
    });
    expect(f.prompts.length).toBe(2);
    expect(r.scorecard).toBeUndefined();
    expect(r.unstructured!.length).toBe(SCORECARD_UNSTRUCTURED_MAX_CHARS);
    expect(getDegraded(ctx)).toEqual(["a1"]);
    const report = scorecardToAnalystReport(r, "Test Analyst");
    expect(report.unstructured).toBe(true);
    expect(report.summary.length).toBeLessThanOrEqual(600);
  });

  it("a repair call that throws keeps the first reply as unstructured text", async () => {
    const f = fakeAgent([
      { note: "first reply" },
      new Error("Mock API Error (400): down"),
    ]);
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: f.agent,
      seat: "a2",
      prompt: "P",
      context: ctx,
      runConfig: {},
    });
    expect(r.unstructured).toContain("first reply");
    expect(getDegraded(ctx)).toEqual(["a2"]);
  });

  it("a provider failure on the first call still throws (the PS1 failed-seat path handles it)", async () => {
    const f = fakeAgent([new Error("Mock API Error (400): down")]);
    await expect(
      runScorecardSeat({
        agent: f.agent,
        seat: "a3",
        prompt: "P",
        context: new SwarmContext(),
        runConfig: {},
      }),
    ).rejects.toThrow(/down/);
  });

  it("scorecardToAnalystReport keeps the engine report shape (insights / anomalies / summary)", () => {
    const report = scorecardToAnalystReport(
      { seat: "a1", scorecard: VALID as any, repaired: false },
      "Test Analyst",
      undefined,
      false,
    );
    expect(report.insights).toEqual(["steam toward the home side"]);
    expect(report.anomalies).toEqual([]);
    expect(report.summary).toContain("Edge 3.4%");
    expect(report.scorecard.seat).toBe("a1");
  });

  it("L66: missing model prose keeps fallback prose free of R# citations and preserves structured picks", () => {
    const v = validateScorecard(JSON.stringify(VALID), "a1");
    expect(v.ok).toBe(true);
    const report = scorecardToAnalystReport(
      { seat: "a1", scorecard: v.scorecard, repaired: false },
      "Test Analyst",
    );
    const prose = [report.summary, ...report.insights, ...report.anomalies].join("\n");
    expect(prose).not.toMatch(/\bR\d+\b/);
    expect(report.scorecard?.picks).toEqual(VALID.picks);
    expect(report.scorecard?.parlay).toEqual(VALID.parlay);
  });

  it("L66: unstructured prose without R# citations stays citation-free and keeps structured picks", () => {
    const v = validateScorecard(JSON.stringify(VALID), "a1");
    expect(v.ok).toBe(true);
    const unstructured = "The model likes the home side but cites no rows.";
    const report = scorecardToAnalystReport(
      { seat: "a1", scorecard: v.scorecard, repaired: true, unstructured },
      "Test Analyst",
    );
    const prose = [report.summary, ...report.insights, report.unstructured ?? ""].join("\n");
    expect(prose).not.toMatch(/\bR\d+\b/);
    expect(report.scorecard?.picks).toEqual(VALID.picks);
  });

  it("L66: model prose with R# citations is preserved unchanged", () => {
    const prose = "R12: sharp reverse line movement on under.\nR45: heavy public fade.\nEdge: 4.2% with confidence: 0.85. Key risk: starting pitcher scratch.";
    const structured = {
      ...VALID,
      picks: [
        { row: "R12", note: "sharp reverse line movement on under" },
        { row: "R45", note: "heavy public fade" },
      ],
      parlay: { rows: ["R12", "R45"], targetFit: "near" },
    };
    const v = validateScorecard(JSON.stringify(structured), "seat-prose");
    expect(v.ok).toBe(true);
    const report = scorecardToAnalystReport(
      { seat: "seat-prose", scorecard: v.scorecard, repaired: true, unstructured: prose },
      "Test Analyst",
    );
    expect(report.summary).toContain(prose);
    expect(report.unstructured).toBe(prose);
    expect(report.insights).toContain("R12: sharp reverse line movement on under");
    expect(report.insights).toContain("R45: heavy public fade");
    expect(report.scorecard?.picks.map((p: any) => p.row)).toEqual(["R12", "R45"]);
  });

  it("L79: negated R# prose creates zero picks and fails closed", () => {
    const prose = "Do not play R11; R24 is a trap";
    const v = validateScorecard(prose, "seat-prose");
    expect(v.ok).toBe(false);
    expect(v.scorecard).toBeUndefined();
    expect(v.synthesized).toBeUndefined();
  });

  it("L79: structured picks are preserved without prose synthesis", () => {
    const structured = {
      ...VALID,
      picks: [{ row: "R12", note: "steam toward the home side" }],
      parlay: { rows: ["R12"], targetFit: "near" },
    };
    const v = validateScorecard(JSON.stringify(structured), "a1");
    expect(v.ok).toBe(true);
    expect(v.synthesized).toBeUndefined();
    expect(v.scorecard?.picks).toEqual([{ row: "R12", note: "steam toward the home side" }]);
    expect(v.scorecard?.parlay).toEqual({ rows: ["R12"], targetFit: "near" });
  });

  it("L79: structured empty picks stay empty", () => {
    const noPlay = { ...VALID, picks: [], status: "no_play" };
    const v = validateScorecard(JSON.stringify(noPlay), "a1");
    expect(v.ok).toBe(true);
    expect(v.scorecard?.picks).toEqual([]);
    expect(v.scorecard?.status).toBe("no_play");
  });

  it("L39c: fills missing critic row_risks from picks + key_risk instead of rejecting a valid scorecard", () => {
    const withoutRisks = {
      ...VALID,
      seat: "critic",
      picks: [{ row: "R12", note: "clean play" }],
      key_risk: "late scratch",
    };
    const v = validateScorecard(JSON.stringify(withoutRisks), "critic", CriticScorecardSchema);
    expect(v.ok).toBe(true);
    expect((v.scorecard as any)?.row_risks).toEqual([{ row: "R12", key_risk: "late scratch" }]);
  });

  it("builds the scorecard response schema per failover target and omits Groq limits for Cohere", async () => {
    const schemasByProvider: Record<string, any> = {};
    ProviderRegistry.register({
      providerName: "groq",
      async call(options: any) {
        schemasByProvider.groq = options.config?.responseJsonSchema;
        return "not valid scorecard";
      },
    } as any);
    ProviderRegistry.register({
      providerName: "cohere",
      async call(options: any) {
        schemasByProvider.cohere = options.config?.responseJsonSchema;
        return JSON.stringify(VALID);
      },
    } as any);
    try {
      const agent = new Agent(
        "Test Analyst",
        "openai/gpt-oss-120b",
        "groq" as any,
        "k",
        undefined,
        [{ provider: "cohere" as any, modelName: "command-a-03-2025", apiKey: "k2" }],
        undefined,
        "a1",
      );
      agent.preserveFallbackOrder = true;
      const context = new SwarmContext();
      const result = await runScorecardSeat({
        agent: agent as any,
        seat: "a1",
        prompt: "P",
        context,
        runConfig: { responseMimeType: "application/json", maxTokens: 800 },
      });
      expect(result.scorecard).toBeDefined();
      expect(JSON.stringify(schemasByProvider.groq)).toContain('"maxLength"');
      expect(JSON.stringify(schemasByProvider.groq)).toContain('"maxItems"');
      expect(schemasByProvider.cohere).toBeDefined();
      expect(JSON.stringify(schemasByProvider.cohere)).not.toContain('maxLength');
      expect(JSON.stringify(schemasByProvider.cohere)).not.toContain('maxItems');
    } finally {
      ProviderRegistry.register(new GroqAdapter());
      ProviderRegistry.register(new CohereAdapter());
    }
  });

  it("L39c: critic scorecard validation fails over to a usable fallback provider before degrading", async () => {
    const calls: string[] = [];
    const invalid = JSON.stringify({
      ...VALID,
      seat: "critic",
      picks: [{ row: "R12" }],
      key_risk: "thin line",
      status: "maybe",
    });
    ProviderRegistry.register({
      providerName: "l39c-bad-critic",
      async call() {
        calls.push("bad");
        return invalid;
      },
    } as any);
    ProviderRegistry.register({
      providerName: "l39c-good-critic",
      async call() {
        calls.push("good");
        return JSON.stringify({
          ...VALID,
          seat: "critic",
          picks: [{ row: "R12", note: "clean play" }],
          key_risk: "thin line",
          status: "ok",
          row_risks: [{ row: "R12", key_risk: "thin line" }],
        });
      },
    } as any);
    const critic = new Agent(
      "Risk Critic",
      "bad-model",
      "l39c-bad-critic" as any,
      "k",
      undefined,
      [{ provider: "l39c-good-critic" as any, modelName: "good-model", apiKey: "k2" }],
      undefined,
      "critic",
    );
    critic.preserveFallbackOrder = true;
    const context = new SwarmContext();
    const res = await runScorecardSeat({
      agent: critic as any,
      seat: "critic",
      prompt: "Audit R12",
      context,
      runConfig: { responseMimeType: "application/json", maxTokens: 800 },
      schema: CriticScorecardSchema,
    });
    expect(res.scorecard?.picks[0]?.row).toBe("R12");
    expect((res.scorecard as any)?.row_risks?.[0]?.row).toBe("R12");
    expect(getDegraded(context)).not.toContain("critic");
    expect(calls).toEqual(["bad", "bad", "good"]);
    expect(context.events.some((e) => e.action === "Critic Scorecard Failover Succeeded")).toBe(true);
  });

  it("L39b: rejects quoted/corrupted/truncated critic JSON and never synthesizes from R# prose", () => {
    const validCritic = { ...VALID, seat: "critic", picks: [{ row: "R12" }], row_risks: [{ row: "R12", key_risk: "thin line" }] };
    expect(
      validateScorecard(JSON.stringify(validCritic), "critic", CriticScorecardSchema).ok,
    ).toBe(true);
    const quoted = JSON.stringify(JSON.stringify(validCritic));
    expect(validateScorecard(quoted, "critic", CriticScorecardSchema).ok).toBe(false);
    const corrupted = '{\\"seat\\":\\"critic\\",\\"picks\\":[{\\"row\\":\\"R12\\"}]}';
    expect(validateScorecard(corrupted, "critic", CriticScorecardSchema).ok).toBe(false);
    const truncated = '{"seat":"critic","picks":[{"row":"R12"}';
    expect(validateScorecard(truncated, "critic", CriticScorecardSchema).ok).toBe(false);
    const prose = "Critic veto: R12 is risky. Key risk: thin line. Confidence: 0.5";
    expect(validateScorecard(prose, "critic", CriticScorecardSchema).ok).toBe(false);
  });

  it("L39b: critic repair accepts a valid retry and rejects corrupted/quoted output after one repair", async () => {
    const corrupted = '{\\"seat\\":\\"critic\\",\\"picks\\":[{\\"row\\":\\"R12\\"}]}';
    const validCritic = JSON.stringify({ ...VALID, seat: "critic", picks: [{ row: "R12" }], row_risks: [{ row: "R12", key_risk: "thin line" }] });
    const recovered = fakeAgent([corrupted, validCritic]);
    const ctxOk = new SwarmContext();
    const ok = await runScorecardSeat({
      agent: recovered.agent,
      seat: "critic",
      prompt: "P",
      context: ctxOk,
      runConfig: { maxTokens: 800 },
      schema: CriticScorecardSchema,
    });
    expect(ok.repaired).toBe(true);
    expect(ok.scorecard?.picks[0]?.row).toBe("R12");
    expect(recovered.prompts.length).toBe(2);
    expect(getDegraded(ctxOk)).toEqual([]);

    const failed = fakeAgent([corrupted, "Critic review: R12 looks risky. Key risk: thin line."]);
    const ctxBad = new SwarmContext();
    const bad = await runScorecardSeat({
      agent: failed.agent,
      seat: "critic",
      prompt: "P",
      context: ctxBad,
      runConfig: { maxTokens: 800 },
      schema: CriticScorecardSchema,
    });
    expect(bad.scorecard).toBeUndefined();
    expect(bad.unstructured).toContain("R12");
    expect(failed.prompts.length).toBe(2);
    expect(getDegraded(ctxBad)).toEqual(["critic"]);
    expect(ctxBad.events.some((e) => e.action === "Scorecard Invalid (one repair attempt)")).toBe(true);
    expect(ctxBad.events.some((e) => e.action === "Scorecard Unstructured (seat degraded)")).toBe(true);
  });

  it("rejects a one-token last-target JSON reply with PARSE_FAILED", async () => {
    ProviderRegistry.register({
      providerName: "mock-one-token" as any,
      async call() {
        return "x";
      },
    } as any);
    const agent = new Agent("Quant Proposer", "mock-model", "mock-one-token" as any, "k", undefined, [], undefined, "a1");
    await expect(
      agent.run("P", new SwarmContext(), { responseMimeType: "application/json", bypassCache: true })
    ).rejects.toThrow(/\[PARSE_FAILED:unparsed_json\]/);
  });

  it("fails over an invalid analyst scorecard to a fallback provider", async () => {
    ProviderRegistry.register({
      providerName: "mock-score-backup" as any,
      async call() {
        return JSON.stringify(VALID);
      },
    } as any);
    const responses = ["not a scorecard", "still not a scorecard"];
    let i = 0;
    const primary: any = {
      role: "Test Analyst",
      provider: "mock-score-primary",
      modelName: "mock-primary-model",
      getFallbacks: () => [{ provider: "mock-score-backup", modelName: "mock-backup-model", apiKey: "k" }],
      async run() {
        return responses[Math.min(i++, responses.length - 1)];
      },
    };
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: primary,
      seat: "a1",
      prompt: "P",
      context: ctx,
      runConfig: {},
    });
    expect(r.scorecard?.picks.length).toBe(2);
    expect(r.repaired).toBe(true);
  });

  it("L79: unstructured prose with R# creates no picks and degrades the seat", async () => {
    const prose = "Do not play R11; R24 is a trap. Strong play on R88: value spread. Edge 2.5%, confidence 0.7. Risk: rain forecast.";
    const f = fakeAgent([prose]);
    const ctx = new SwarmContext();
    const r = await runScorecardSeat({
      agent: f.agent,
      seat: "a-prose",
      prompt: "P",
      context: ctx,
      runConfig: {},
    });
    expect(r.scorecard).toBeUndefined();
    expect(r.unstructured).toContain("Do not play R11");
    expect(getDegraded(ctx)).toEqual(["a-prose"]);
    const report = scorecardToAnalystReport(r, "Prose Analyst");
    expect(report.scorecard).toBeUndefined();
    expect(report.unstructured).toBe(true);
    expect(report.insights).toEqual([]);
    expect(report.summary).toContain("Do not play R11");
  });
});

describe("L78 scorecard win_probability", () => {
  it("prompts and response schema request a per-pick win probability separate from confidence", () => {
    const prompt = renderScorecardInstruction("a1");
    expect(prompt).toContain('"win_probability":0.62');
    expect(prompt).toContain("win_probability");
    expect(prompt).toContain("not confidence");
    const schema = buildScorecardResponseSchema(AnalystScorecardSchema, false);
    expect(schema.properties.picks.items.properties.win_probability).toEqual({ type: "number" });
    expect(schema.properties.win_probability).toEqual({ type: "number" });
  });

  it("normalizes pick and top-level win_probability aliases and percentages", () => {
    const percentage = validateScorecard(
      JSON.stringify({ ...VALID, picks: [{ row: "R12", winProbability: "62%" }] }),
      "a1"
    );
    expect(percentage.ok).toBe(true);
    expect(percentage.scorecard?.picks[0]?.win_probability).toBeCloseTo(0.62, 4);

    const topLevel = validateScorecard(
      JSON.stringify({ ...VALID, picks: [{ row: "R12" }], win_probability: 67.5 }),
      "a1"
    );
    expect(topLevel.ok).toBe(true);
    expect(topLevel.scorecard?.picks[0]?.win_probability).toBeCloseTo(0.675, 4);

    expect(
      AnalystScorecardSchema.safeParse({
        ...VALID,
        picks: [{ row: "R12", win_probability: 1.2 }],
      }).success
    ).toBe(false);
  });

  it("includes explicit win probability in the analyst report insights", () => {
    const validated = validateScorecard(
      JSON.stringify({ ...VALID, picks: [{ row: "R12", win_probability: 0.675 }] }),
      "a1"
    );
    expect(validated.ok).toBe(true);
    const report = scorecardToAnalystReport(
      { seat: "a1", scorecard: validated.scorecard, repaired: false },
      "Quant"
    );
    expect(report.insights).toContain("Win probability R12 67.5%");
  });
});

describe("scorecard response schema required field for every provider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const schemaV2 = buildScorecardResponseSchema(AnalystScorecardSchema, true);
  const schemaV2Limits = buildScorecardResponseSchema(AnalystScorecardSchema, true, { includeLimits: true });

  const assertRequiredLists = (node: any, path = "$") => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((value, index) => assertRequiredLists(value, `${path}[${index}]`));
      return;
    }
    if (node.type === "object" || node.properties) {
      expect(Array.isArray(node.required), `${path}.required is a list`).toBe(true);
      expect([...node.required].sort(), `${path}.required lists every property`).toEqual(
        Object.keys(node.properties || {}).sort()
      );
      expect(node.additionalProperties, `${path}.additionalProperties`).toBe(false);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties" && value && typeof value === "object") {
        for (const [prop, propSchema] of Object.entries(value as Record<string, unknown>)) {
          assertRequiredLists(propSchema, `${path}.properties.${prop}`);
        }
      } else if (key !== "required") {
        assertRequiredLists(value, `${path}.${key}`);
      }
    }
  };

  // Groq strict structured-output rules: every object node closes with
  // additionalProperties:false and lists every property in required.
  const groqStrictValidatorPasses = (root: any): boolean => {
    const visit = (node: any): boolean => {
      if (!node || typeof node !== "object") return true;
      if (Array.isArray(node)) return node.every(visit);
      if (node.type === "object" || node.properties || node.required) {
        if (node.additionalProperties !== false) return false;
        if (!Array.isArray(node.required)) return false;
        const keys = Object.keys(node.properties || {});
        if (keys.length !== node.required.length) return false;
        if (!keys.every((key) => node.required.includes(key))) return false;
      }
      for (const forbidden of ["anyOf", "oneOf", "allOf", "not"]) {
        if (forbidden in node) return false;
      }
      return Object.values(node).every(visit);
    };
    return visit(root);
  };

  const captureBodies = async (): Promise<any[]> => {
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(String(init.body)));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            choices: [{ message: { content: '{"seat":"a1","picks":[]}' }, finish_reason: "stop" }],
          }),
        } as any;
      })
    );
    return bodies;
  };

  const strictConfig = (schema: Record<string, any>) => ({
    responseMimeType: "application/json",
    responseJsonSchema: schema,
    strictJsonSchema: true,
  });

  it("builds every provider request schema with a required list and a Groq-valid shape", async () => {
    expect(groqStrictValidatorPasses(schemaV2)).toBe(true);
    expect(groqStrictValidatorPasses(schemaV2Limits)).toBe(true);

    const providerSchemas: Array<{ provider: string; schema: any }> = [];

    {
      const bodies = await captureBodies();
      await new GroqAdapter().call({
        apiKey: "gsk-test",
        modelName: "openai/gpt-oss-120b",
        prompt: "Return the scorecard JSON.",
        role: "a1",
        agentId: "a1",
        config: strictConfig(schemaV2Limits),
      } as any);
      const schema = bodies[0]?.response_format?.json_schema?.schema;
      expect(bodies[0]?.response_format?.type).toBe("json_schema");
      providerSchemas.push({ provider: "groq", schema });
      expect(groqStrictValidatorPasses(schema)).toBe(true);
    }

    {
      const bodies = await captureBodies();
      await new NvidiaAdapter().call({
        apiKey: "nvapi-test",
        modelName: "nvidia/llama-3.3-nemotron-super-49b-v1.5",
        prompt: "Return the scorecard JSON.",
        role: "a1",
        agentId: "a1",
        config: strictConfig(schemaV2),
      } as any);
      providerSchemas.push({ provider: "nvidia", schema: bodies[0]?.response_format?.json_schema?.schema });
    }

    {
      const bodies = await captureBodies();
      await new OpenRouterAdapter().call({
        apiKey: "sk-or-v1-test",
        modelName: "openrouter/free",
        prompt: "Return the scorecard JSON.",
        role: "a1",
        agentId: "a1",
        config: strictConfig(schemaV2),
      } as any);
      providerSchemas.push({ provider: "openrouter", schema: bodies[0]?.response_format?.json_schema?.schema });
    }

    {
      const bodies = await captureBodies();
      await new CloudflareAdapter().call({
        apiKey: "acct:token",
        modelName: "@cf/meta/llama-3.2-3b-instruct",
        prompt: "Return the scorecard JSON.",
        role: "a1",
        agentId: "a1",
        config: strictConfig(schemaV2),
      } as any);
      providerSchemas.push({ provider: "cloudflare", schema: bodies[0]?.response_format?.json_schema?.schema });
    }

    {
      const bodies = await captureBodies();
      await new CohereAdapter().call({
        apiKey: "co-key",
        modelName: "command-a-03-2025",
        prompt: "Return the scorecard JSON.",
        role: "a1",
        agentId: "a1",
        config: { responseMimeType: "application/json", responseJsonSchema: schemaV2 },
      } as any);
      providerSchemas.push({ provider: "cohere", schema: bodies[0]?.response_format?.json_schema?.schema });
    }

    // Gemini keeps JSON mode for proposer seats but omits the schema (PR #510);
    // non-proposer seats keep the schema, which must still be valid.
    const baseOptions = {
      apiKey: "gem-key",
      modelName: "gemini-3.5-flash-lite",
      prompt: "Return the scorecard JSON.",
      config: strictConfig(schemaV2),
    };
    const geminiCriticConfig = buildGeminiRequestConfig("gemini-3.5-flash-lite", {
      ...baseOptions,
      role: "critic",
      agentId: "critic",
    } as any);
    providerSchemas.push({ provider: "gemini", schema: geminiCriticConfig.responseJsonSchema });
    const geminiProposerConfig = buildGeminiRequestConfig("gemini-3.5-flash-lite", {
      ...baseOptions,
      role: "a1",
      agentId: "a1",
    } as any);
    expect(geminiProposerConfig.responseMimeType).toBe("application/json");
    expect(geminiProposerConfig.responseJsonSchema).toBeUndefined();

    for (const { provider, schema } of providerSchemas) {
      expect(Array.isArray(schema?.required), `${provider} root required is a list`).toBe(true);
      assertRequiredLists(schema);
      expect(groqStrictValidatorPasses(schema), `${provider} schema passes the Groq strict validator`).toBe(true);
    }
  });
});
