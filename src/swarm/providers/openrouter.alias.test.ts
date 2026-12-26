import { describe, it, expect, afterEach, vi } from "vitest";
import { OpenRouterAdapter } from "./openrouter.ts";

const ULTRA = "nvidia/nemotron-3-ultra-550b-a55b:free";
const NEUTRAL = "google/gemma-4-31b-it:free";

describe("OpenRouter model routing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the Nemotron Ultra id unchanged", async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true}' } }],
          }),
          { status: 200 },
        );
      }),
    );
    await new OpenRouterAdapter().call({
      modelName: ULTRA,
      prompt: "hi",
      apiKey: "sk-or-v1-test",
    } as any);
    expect(bodies[0].model).toBe(ULTRA);
  });

  it("retries without response_format if model returns 400 format error", async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response("Unsupported parameter: response_format", { status: 400 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"status":"ok_openrouter"}' } }],
          }),
          { status: 200 },
        );
      }),
    );
    const result = await new OpenRouterAdapter().call({
      modelName: NEUTRAL,
      prompt: "hi",
      apiKey: "sk-or-v1-test",
      config: { responseMimeType: "application/json" },
    } as any);

    expect(bodies.length).toBe(2);
    expect(bodies[0].response_format).toEqual({ type: "json_object" });
    expect(bodies[1].response_format).toBeUndefined();
    expect(result).toBe('{"status":"ok_openrouter"}');
  });

  it("sends strict response_format.json_schema when enabled, captures the exact body, and downgrades on 400", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const schema = {
      type: "object",
      properties: {
        seat: { type: "string" },
        verdicts: { type: "array", items: { type: "object" } },
      },
      required: ["seat", "verdicts"],
      additionalProperties: false,
    };
    const bodies: any[] = [];
    const captures: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response("response_format json_schema rejected by model", { status: 400 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"seat":"critic","verdicts":[]}' } }],
          }),
          { status: 200 },
        );
      }),
    );
    const result = await new OpenRouterAdapter().call({
      modelName: ULTRA,
      prompt: "hi",
      systemInstruction: "system rules",
      apiKey: "sk-or-v1-test",
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: schema,
        strictJsonSchema: true,
        maxTokens: 2000,
      },
      onRequest: (capture: any) => captures.push(capture),
    } as any);

    expect(result).toBe('{"seat":"critic","verdicts":[]}');
    expect(bodies.length).toBe(2);
    expect(bodies[0].response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "swarm_response", strict: true, schema },
    });
    expect(bodies[1].response_format).toEqual({ type: "json_object" });
    expect(bodies[0].model).toBe(ULTRA);
    expect(bodies[0].max_tokens).toBe(16848);
    expect(captures.length).toBeGreaterThanOrEqual(2);
    expect(captures[0]).toMatchObject({
      source: "provider",
      provider: "openrouter",
      model: ULTRA,
      maxTokens: 16848,
      responseFormat: {
        type: "json_schema",
        json_schema: { name: "swarm_response", strict: true, schema },
      },
    });
    expect(captures[0].body.model).toBe(ULTRA);
    expect(captures[0].body.max_tokens).toBe(16848);
    expect(JSON.stringify(captures[0].body.messages)).toContain("system rules");
    expect(JSON.stringify(captures[0].body.messages)).toContain("hi");
    expect(captures[1].responseFormat).toEqual({ type: "json_object" });
    expect(warnings).toHaveBeenCalled();
  });

  it("transparently falls back to openrouter/free when upstream Nvidia endpoint returns 404", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        if (body.model === NEUTRAL) {
          return new Response(
            JSON.stringify({
              error: {
                message: "Provider returned error",
                code: 404,
                metadata: { provider_name: "Nvidia" },
              },
            }),
            { status: 404 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"status":"fallback_ok"}' } }],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await new OpenRouterAdapter().call({
      modelName: NEUTRAL,
      prompt: "hi",
      apiKey: "sk-or-v1-test",
    } as any);

    expect(bodies.length).toBe(2);
    expect(bodies[0].model).toBe(NEUTRAL);
    expect(bodies[1].model).toBe("openrouter/free");
    expect(result).toBe('{"status":"fallback_ok"}');
  });
});
