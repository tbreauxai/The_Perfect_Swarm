import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GroqAdapter, computeGroqScorecardMaxTokens } from "./groq.ts";
import { LimiterSkipError, globalProviderLimiter } from "./limiter.ts";

describe("Groq cap path: min(cap, real max, 7000 - ceil(promptChars/4)); real TPM limit only", () => {
  const originalFetch = globalThis.fetch;
  let bodies: any[] = [];

  beforeEach(() => {
    globalProviderLimiter.reset();
    bodies = [];
    globalThis.fetch = vi
      .fn()
      .mockImplementation(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: '{"status":"ok"}' } }],
            usage: { total_tokens: 10 },
          }),
        };
      }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // promptChars = system instruction + prompt (the prompt stays under the 18,000-char chat cap here).
  const call = (config: any, promptChars = 4_000, systemChars = 0) =>
    new GroqAdapter().call({
      modelName: "openai/gpt-oss-120b",
      prompt: "x".repeat(promptChars),
      systemInstruction: systemChars ? "s".repeat(systemChars) : undefined,
      apiKey: "gsk-test",
      role: "Line Analyst",
      config,
    });

  it("formula: min(cap, 7000 - ceil(chars/4))", () => {
    expect(computeGroqScorecardMaxTokens(800, 4_000)).toBe(800); // remainder 6000
    expect(computeGroqScorecardMaxTokens(1500, 24_000)).toBe(1000); // remainder 1000
    expect(computeGroqScorecardMaxTokens(800, 24_801)).toBe(799); // ceil(24801/4) = 6201
  });

  it("chat, explicit 800 cap adds only the reasoning reserve: 1824", async () => {
    await call({ groqMode: "chat", maxTokens: 800, maxTokensCap: 800 });
    expect(bodies[0].max_tokens).toBe(1824);
  });

  it("chat, explicit cap 3000 is not clamped by an invented 2000 ceiling: 4024 with reserve", async () => {
    await call({ groqMode: "chat", maxTokensCap: 3000 });
    expect(bodies[0].max_tokens).toBe(4024);
  });

  it("chat skips with LimiterSkipError when the TPM remainder is below the 1,624 minimum (cap 1500, 24,000 chars => 1000)", async () => {
    await expect(call({ groqMode: "chat", maxTokensCap: 1500 }, 18_000, 6_000)).rejects.toBeInstanceOf(LimiterSkipError);
    expect(bodies).toHaveLength(0);
  });

  it("chat skips with LimiterSkipError when the remainder is under 1,624 (25,000 chars => 750)", async () => {
    await expect(call({ groqMode: "chat" }, 18_000, 7_000)).rejects.toBeInstanceOf(LimiterSkipError);
    expect(bodies).toHaveLength(0);
  });

  it("chat without a cap uses the 4,608 output cap", async () => {
    await call({ groqMode: "chat" });
    expect(bodies[0].max_tokens).toBe(4_608);
    expect(bodies[0].max_completion_tokens).toBe(4_608);
  });

  it("uses a unary request when strictJsonSchema is true", async () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
    await call({
      groqMode: "chat",
      responseMimeType: "application/json",
      strictJsonSchema: true,
      responseJsonSchema: schema,
    });
    expect(bodies[0].stream).toBe(false);
    expect(bodies[0].response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "swarm_response", strict: true, schema },
    });
  });
});
