import { afterEach, describe, expect, it, vi } from "vitest";
import { GroqAdapter } from "./groq.ts";
import { CohereAdapter } from "./cohere.ts";
import { OpenRouterAdapter } from "./openrouter.ts";

describe("provider reasoning configuration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adds reasoning to OpenRouter requests only when configured", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
          { status: 200 },
        );
      }),
    );

    const adapter = new OpenRouterAdapter();
    const reasoning = { enabled: false, exclude: true };
    await adapter.call({
      modelName: "nvidia/nemotron-3.5-lightning:free",
      prompt: "test",
      apiKey: "sk-or-v1-test",
      config: { reasoning },
    });
    await adapter.call({
      modelName: "nvidia/nemotron-3.5-lightning:free",
      prompt: "test",
      apiKey: "sk-or-v1-test",
    });

    expect(bodies[0]?.reasoning).toEqual(reasoning);
    expect(bodies[1]).not.toHaveProperty("reasoning");
  });

  it("does not retry an OpenRouter finish_reason length cap on the same model; Agent moves to the next provider", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: Record<string, any>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "" }, finish_reason: "length" }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 800,
              completion_tokens_details: { reasoning_tokens: 800 },
            },
          }),
          { status: 200 },
        );
      }),
    );

    try {
      await expect(
        new OpenRouterAdapter().call({
          modelName: "nvidia/nemotron-3.5-lightning:free",
          prompt: "Audit the slate",
          apiKey: "sk-or-v1-test",
          role: "Risk Critic",
          config: { responseMimeType: "application/json", maxTokens: 800 },
        }),
      ).rejects.toThrow(/\[EMPTY_COMPLETION\]/);

      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty("reasoning");
      expect(bodies[0]?.max_tokens).toBe(800);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not retry a truncated OpenRouter reasoning cap with reasoning disabled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: Record<string, any>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: '{"seat":"critic","picks":[{"row":"R12"' },
                finish_reason: "length",
              },
            ],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 800,
              completion_tokens_details: { reasoning_tokens: 650 },
            },
          }),
          { status: 200 },
        );
      }),
    );

    try {
      await expect(
        new OpenRouterAdapter().call({
          modelName: "nvidia/nemotron-3.5-lightning:free",
          prompt: "Audit the slate",
          apiKey: "sk-or-v1-test",
          role: "Risk Critic",
          config: { responseMimeType: "application/json", maxTokens: 800 },
        }),
      ).rejects.toThrow(/\[PARSE_FAILED:max_tokens\]/);

      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty("reasoning");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not retry a length cap when reasoning is already disabled", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "" }, finish_reason: "length" }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 800,
              completion_tokens_details: { reasoning_tokens: 800 },
            },
          }),
          { status: 200 },
        );
      }),
    );

    await expect(
      new OpenRouterAdapter().call({
        modelName: "nvidia/nemotron-3.5-lightning:free",
        prompt: "Audit the slate",
        apiKey: "sk-or-v1-test",
        role: "Risk Critic",
        config: {
          responseMimeType: "application/json",
          maxTokens: 800,
          reasoning: { enabled: false, exclude: true },
        },
      }),
    ).rejects.toThrow(/\[EMPTY_COMPLETION\].*finish_reason=length/);
    expect(calls).toBe(1);
  });

  it("does not add the OpenRouter reasoning field to Groq or Cohere requests", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
          { status: 200 },
        );
      }),
    );

    const options = {
      modelName: "test-model",
      prompt: "test",
      apiKey: "test-key",
      config: { reasoning: { enabled: false, exclude: true } },
    };
    await new GroqAdapter().call(options);
    await new CohereAdapter().call(options);

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toHaveProperty("reasoning");
    expect(bodies[1]).not.toHaveProperty("reasoning");
  });
});
