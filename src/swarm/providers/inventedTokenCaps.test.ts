import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../agent.ts";
import { SwarmContext } from "../context.ts";
import { ProviderRegistry } from "./registry.ts";
import { globalProviderLimiter } from "./limiter.ts";
import { globalTokenBudgetManager } from "../loadBalancer.ts";
import { OpenRouterAdapter } from "./openrouter.ts";
import { NvidiaAdapter } from "./nvidia.ts";
import { CloudflareAdapter } from "./cloudflare.ts";
import { CohereAdapter } from "./cohere.ts";
import { GroqAdapter } from "./groq.ts";
import { buildGeminiRequestConfig } from "./gemini.ts";
import { DEFAULT_SEAT_MAX_OUTPUT_TOKENS, GEMINI_SEAT_MAX_OUTPUT_TOKENS, NVIDIA_SEAT_MAX_OUTPUT_TOKENS } from "../capabilityRegistry.ts";
import * as scorecardModule from "../engine/scorecard.ts";
import * as scorecardCriticModule from "../engine/scorecardCritic.ts";

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_provider: any, fn: () => Promise<any>) => fn(),
};

const okResponse = (content = '{"ok":true}') =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }),
    { status: 200 },
  );

describe("invented completion-token caps are removed", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
  });

  it("removes the 800 scorecard analyst and 2000 scorecard critic constants and defaults", () => {
    expect("SCORECARD_ANALYST_MAX_TOKENS" in scorecardModule).toBe(false);
    expect("SCORECARD_CRITIC_MAX_TOKENS" in scorecardCriticModule).toBe(false);
    expect(scorecardModule.scorecardAnalystMaxTokens(undefined)).toBeUndefined();
    expect(scorecardModule.scorecardAnalystMaxTokens({ scorecardAnalystMaxTokens: 450 } as any)).toBe(450);
  });

  it("caps requests at the seat output cap and keeps the reasoning reserve only for lower caller caps", () => {
    const gemini = buildGeminiRequestConfig("gemini-4-helium", {
      modelName: "gemini-4-helium",
      prompt: "Audit",
      apiKey: "k",
    } as any);
    expect(gemini.maxOutputTokens).toBe(GEMINI_SEAT_MAX_OUTPUT_TOKENS);

    const geminiCapped = buildGeminiRequestConfig("gemini-4-helium", {
      modelName: "gemini-4-helium",
      prompt: "Audit",
      apiKey: "k",
      config: { maxTokens: 800 },
    } as any);
    expect(geminiCapped.maxOutputTokens).toBe(6_944);

    const geminiLiteCapped = buildGeminiRequestConfig("gemini-3.5-flash-lite", {
      modelName: "gemini-3.5-flash-lite",
      prompt: "Audit",
      apiKey: "k",
      config: { maxTokens: 800 },
    } as any);
    // 800 + 2048 reasoning reserve, with the invented 4096 floor removed.
    expect(geminiLiteCapped.maxOutputTokens).toBe(2_848);
  });

  it("Omits low adapter defaults for OpenRouter, NVIDIA, Cloudflare, Cohere, and Groq", async () => {
    const bodies: Record<string, any>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return okResponse();
      }),
    );

    await new OpenRouterAdapter().call({
      modelName: "nvidia/nemotron-3.5-lightning:free",
      prompt: "Audit",
      apiKey: "sk-or-v1-test",
    });
    await new NvidiaAdapter().call({
      modelName: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      prompt: "Audit",
      apiKey: "nvapi-test",
    });
    await new NvidiaAdapter().call({
      modelName: "meta/llama-3.3-70b-instruct",
      prompt: "Audit",
      apiKey: "nvapi-test",
    });
    await new CloudflareAdapter().call({
      modelName: "@cf/openai/gpt-oss-120b",
      prompt: "Audit",
      apiKey: "account:token",
    });
    await new CohereAdapter().call({
      modelName: "command-a-03-2025",
      prompt: "Audit",
      apiKey: "cohere-test",
    });
    await new CohereAdapter().call({
      modelName: "command-a-plus-05-2026",
      prompt: "Audit",
      apiKey: "cohere-test",
    });
    await new GroqAdapter().call({
      modelName: "openai/gpt-oss-120b",
      prompt: "x".repeat(4_000),
      apiKey: "gsk-test",
      role: "Market Proposer",
      config: { groqMode: "chat" },
    });

    expect(bodies[0]?.max_tokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(bodies[1]?.max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
    expect(bodies[2]?.max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
    expect(bodies[3]?.max_tokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(bodies[4]?.max_tokens).toBe(8_192);
    expect(bodies[5]?.max_tokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    // Groq: 7,000 TPM - ceil(4,000 / 4) = 6,000, not the old 2,000 chat cap or 1,500 gpt-oss cap.
    expect(bodies[6]?.max_tokens).toBe(6_000);
    expect(bodies[6]?.max_completion_tokens).toBe(6_000);
  });

  it("sends a Groq prompt with a TPM remainder under 800 instead of skipping the seat", async () => {
    const bodies: Record<string, any>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return okResponse();
      }),
    );

    await new GroqAdapter().call({
      modelName: "openai/gpt-oss-120b",
      prompt: "x".repeat(18_000),
      systemInstruction: "S".repeat(7_000),
      apiKey: "gsk-test",
      role: "Data Analyst",
      config: { groqMode: "chat" },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.max_tokens).toBe(750);
  });

  it("lets a reasoning model that needs more than 800 tokens return visible text", async () => {
    const bodies: Record<string, any>[] = [];
    let returnedVisible = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        // Simulate hidden thinking (1,500 tokens) plus >800 visible tokens, only possible
        // because the completion budget is not the old 800-token scorecard cap.
        const visible = JSON.stringify({
          summary: "visible-after-reasoning",
          insights: ["edge"],
          anomalies: [],
          picks: [],
          detail: "v".repeat(4_000),
        });
        returnedVisible = visible.length > 800;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: visible }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 3_200,
              completion_tokens_details: { reasoning_tokens: 1_500 },
            },
          }),
          { status: 200 },
        );
      }),
    );
    vi.spyOn(globalProviderLimiter, "run").mockImplementation(async (_req: any, fn: () => Promise<any>) => fn());
    ProviderRegistry.register(new OpenRouterAdapter());

    const agent = new Agent(
      "Quant Proposer",
      "nvidia/nemotron-3.5-lightning:free",
      "openrouter",
      "sk-or-v1-test",
      undefined,
      [],
      lbStub,
      "a1",
    );
    const result: any = await agent.run("Audit the slate", new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });

    expect(returnedVisible).toBe(true);
    expect(result.summary).toBe("visible-after-reasoning");
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    const auditBody = bodies[bodies.length - 1]!;
    expect(auditBody.max_tokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(auditBody.max_tokens).toBeGreaterThan(800);

    // An explicit 800 cap still gets the reasoning reserve so hidden thinking cannot eat it.
    bodies.length = 0;
    await new OpenRouterAdapter().call({
      modelName: "nvidia/nemotron-3.5-lightning:free",
      prompt: "Audit",
      apiKey: "sk-or-v1-test",
      role: "Risk Critic",
      config: { responseMimeType: "application/json", maxTokens: 800 },
    });
    expect(bodies[0]?.max_tokens).toBe(4_896);
  });
});
