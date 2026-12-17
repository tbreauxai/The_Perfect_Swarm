import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Agent, DEFAULT_PROVIDER_MODELS } from "./agent.ts";
import { SwarmContext } from "./context.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import { GeminiAdapter } from "./providers/gemini.ts";
import { MistralAdapter } from "./providers/mistral.ts";
import { GroqAdapter } from "./providers/groq.ts";
import { globalProviderLimiter } from "./providers/limiter.ts";
import { globalPayloadCache, PayloadCache } from "./cache.ts";
import { globalTokenBudgetManager } from "./loadBalancer.ts";

const calls: string[] = [];

function registerMock(name: string, ok: boolean, output?: string) {
  ProviderRegistry.register({
    providerName: name,
    async call() {
      calls.push(name);
      if (!ok) throw new Error("Mock API Error (400): primary down");
      return output ?? JSON.stringify({ source: name });
    },
  } as any);
}

// Load balancer stub that scores 'order-b-mock' highest, so a re-sort would put it first.
const lbFavoringB: any = {
  calculateScore: (p: string) => (p === "order-b-mock" ? 100 : 0),
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

describe("Agent fallback order (PS3 preserveFallbackOrder)", () => {
  beforeEach(() => {
    calls.length = 0;
    globalProviderLimiter.reset();
    registerMock("order-dead-mock", false);
    registerMock("order-a-mock", true);
    registerMock("order-b-mock", true);
  });

  afterEach(() => {
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new MistralAdapter());
    ProviderRegistry.register(new GroqAdapter());
    globalProviderLimiter.reset();
  });

  const fallbacks = [
    { provider: "order-a-mock" as any, apiKey: "k", modelName: "a" },
    { provider: "order-b-mock" as any, apiKey: "k", modelName: "b" },
  ];

  it("keeps the configured order when preserveFallbackOrder is true (no load-balancer re-sort)", async () => {
    const agent = new Agent(
      "Manager Node",
      "m",
      "order-dead-mock" as any,
      "k",
      undefined,
      fallbacks,
      lbFavoringB,
    );
    agent.preserveFallbackOrder = true;
    const result = await agent.run("prompt", new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });
    expect(result.source).toBe("order-a-mock");
    expect(calls).toEqual(["order-dead-mock", "order-a-mock"]);
  });

  it("still re-sorts by load-balancer score when the flag is off (analyst default)", async () => {
    const agent = new Agent(
      "Analyst",
      "m",
      "order-dead-mock" as any,
      "k",
      undefined,
      fallbacks,
      lbFavoringB,
    );
    const result = await agent.run("prompt 2", new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });
    expect(result.source).toBe("order-b-mock");
  });

  it("L45: resolves symbolic default models to provider defaults for primary and fallback targets", async () => {
    let primaryModel = "";
    let fallbackModel = "";
    ProviderRegistry.register({
      providerName: "gemini",
      async call(opts: any) {
        primaryModel = opts.modelName;
        throw new Error("Mock API Error (400): primary unavailable");
      },
    } as any);
    ProviderRegistry.register({
      providerName: "groq",
      async call(opts: any) {
        fallbackModel = opts.modelName;
        return JSON.stringify({ source: "groq" });
      },
    } as any);
    const agent = new Agent(
      "Meta-Learning Reflection Agent",
      "default",
      "gemini",
      "g-key",
      undefined,
      [{ provider: "groq", apiKey: "q-key", modelName: "default" }],
    );
    expect(agent.modelName).toBe(DEFAULT_PROVIDER_MODELS.gemini);
    const result = await agent.run("symbolic default reflection", new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });
    expect(primaryModel).toBe(DEFAULT_PROVIDER_MODELS.gemini);
    expect(fallbackModel).toBe(DEFAULT_PROVIDER_MODELS.groq);
    expect(result.source).toBe("groq");
  });

  it("fails over from an empty completion without emitting a completed empty object", async () => {
    registerMock("order-empty-mock", true, "");
    const agent = new Agent(
      "Manager Node",
      "empty",
      "order-empty-mock" as any,
      "k",
      undefined,
      fallbacks,
      lbFavoringB,
    );
    agent.preserveFallbackOrder = true;
    const context = new SwarmContext();

    const result = await agent.run("empty completion fallback", context, {
      responseMimeType: "application/json",
      bypassCache: true,
    });

    expect(result.source).toBe("order-a-mock");
    expect(calls).toEqual(["order-empty-mock", "order-a-mock"]);
    expect(context.events.some(
      (event) => event.action === "Completed execution" && JSON.stringify(event.output) === "{}",
    )).toBe(false);
  });

  it("retries a single empty target, fails with EMPTY_COMPLETION, and does not cache it", async () => {
    const provider = "empty-single-mock";
    const model = "empty-single-model";
    const prompt = "empty completion is not cached";
    const fingerprint = PayloadCache.computeFingerprint(
      "agent_run:Empty Single",
      prompt,
      { model, maxTokens: 1500 },
    );
    globalPayloadCache.invalidate(fingerprint);
    registerMock(provider, true, "");
    const agent = new Agent("Empty Single", model, provider as any, "k");
    const context = new SwarmContext();

    await expect(agent.run(prompt, context, {
      responseMimeType: "application/json",
    })).rejects.toThrow("EMPTY_COMPLETION");

    expect(calls).toEqual([provider, provider]);
    expect(globalPayloadCache.get(fingerprint)).toBeNull();
    expect(context.events.at(-1)?.action).toBe("Failed execution");
    expect(context.events.at(-1)?.error).toContain("EMPTY_COMPLETION");
    expect(context.events.some((event) => event.action === "Completed execution")).toBe(false);
  });

  it("does not write the agent payload cache when bypassCache is true, then writes on a normal run", async () => {
    const provider = "bypass-write-mock";
    const model = "bypass-write-model";
    const prompt = "force full consensus should not seed the agent cache";
    const fingerprint = PayloadCache.computeFingerprint(
      "agent_run:Manager Node",
      prompt,
      { model, maxTokens: 1500 },
    );
    globalPayloadCache.invalidate(fingerprint);
    registerMock(provider, true, JSON.stringify({ source: provider }));
    const agent = new Agent("Manager Node", model, provider as any, "k");

    await agent.run(prompt, new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });
    expect(globalPayloadCache.get(fingerprint)).toBeNull();

    await agent.run(prompt, new SwarmContext(), {
      responseMimeType: "application/json",
    });
    expect(globalPayloadCache.get(fingerprint)).not.toBeNull();
  });

  it("in configured order, skips an open circuit and a dead model without calling them", async () => {
    registerMock("gemini", true);
    registerMock("mistral", true);
    registerMock("groq", true);
    for (let i = 0; i < 3; i++) {
      globalProviderLimiter.recordFailure(
        "gemini",
        "gemini-2.5-flash",
        "[RATE_LIMIT_429] x",
      );
      globalProviderLimiter.recordFailure(
        "gemini",
        "gemini-2.5-flash-lite",
        "[RATE_LIMIT_429] x",
      );
    }
    globalProviderLimiter.recordFailure(
      "mistral",
      "dead-model",
      "Mistral API Error (404): model not found",
    );

    // Same shape as MANAGER_CHAIN: gemini (circuit open, both models), mistral (dead model), then groq.
    const agent = new Agent(
      "Manager Node",
      "m",
      "order-dead-mock" as any,
      "k",
      undefined,
      [
        {
          provider: "gemini" as any,
          apiKey: "k",
          modelName: "gemini-2.5-flash",
        },
        {
          provider: "gemini" as any,
          apiKey: "k",
          modelName: "gemini-2.5-flash-lite",
        },
        { provider: "mistral" as any, apiKey: "k", modelName: "dead-model" },
        {
          provider: "groq" as any,
          apiKey: "k",
          modelName: "openai/gpt-oss-120b",
        },
      ],
      lbFavoringB,
    );
    agent.preserveFallbackOrder = true;
    const result = await agent.run("prompt 3", new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });
    expect(result.source).toBe("groq");
    expect(calls).toEqual(["order-dead-mock", "groq"]);
  });

  it("when canAllocate fails, awaits budget window and retries primary instead of shifting seat", async () => {
    let callCount = 0;
    ProviderRegistry.register({
      providerName: "retry-rate-limit-primary",
      async call() {
        callCount++;
        return JSON.stringify({ source: "primary" });
      },
    } as any);

    let allocateAttempts = 0;
    const canAllocateSpy = vi.spyOn(globalTokenBudgetManager, "canAllocate").mockImplementation(() => {
      allocateAttempts++;
      return allocateAttempts > 1;
    });

    const waitSpy = vi.spyOn(globalProviderLimiter, "budgetWaitMs").mockReturnValue(10);

    const agent = new Agent("Test Agent", "m", "retry-rate-limit-primary" as any, "k");
    const result = await agent.run("test prompt", new SwarmContext(), {
      responseMimeType: "application/json",
      bypassCache: true,
    });

    expect(allocateAttempts).toBe(2);
    expect(callCount).toBe(1);
    expect(result.source).toBe("primary");

    canAllocateSpy.mockRestore();
    waitSpy.mockRestore();
  });

  it("emits Provider Skipped for skipped targets and names the real fallback in Provider Failover Triggered", async () => {
    const skipSpy = vi.spyOn(globalProviderLimiter, "getSkipReason").mockImplementation((provider: string) => {
      return provider === "order-a-mock" ? "cooldown active" : null;
    });

    const ctx = new SwarmContext();
    const agent = new Agent(
      "Manager Node",
      "m",
      "order-dead-mock" as any,
      "k",
      undefined,
      fallbacks,
    );
    agent.preserveFallbackOrder = true;

    const result = await agent.run("prompt", ctx, {
      responseMimeType: "application/json",
      bypassCache: true,
    });

    expect(result.source).toBe("order-b-mock");

    const failoverEv = ctx.events.find((e) => e.action === "Provider Failover Triggered" && e.output?.fallbackProvider);
    expect(failoverEv).toBeDefined();
    expect(failoverEv?.modelName).toBe("order-dead-mock -> order-b-mock");
    expect(failoverEv?.output?.fallbackProvider).toBe("order-b-mock");
    expect(failoverEv?.failover?.toProvider).toBe("order-b-mock");

    const skippedEv = ctx.events.find((e) => e.action === "Provider Skipped");
    expect(skippedEv).toBeDefined();
    expect(skippedEv?.output?.provider).toBe("order-a-mock");
    expect(skippedEv?.output?.reason).toBe("cooldown active");

    skipSpy.mockRestore();
  });

  it("skips in-place Gemini 503 retry sleep when skip503Retry is true", async () => {
    globalProviderLimiter.reset();
    const sleepSpy = vi.spyOn(globalProviderLimiter as any, "sleep").mockResolvedValue(undefined);
    let attempts = 0;
    await expect(
      globalProviderLimiter.run(
        {
          provider: "gemini",
          model: "gemini-4-hydrogen",
          estTokens: 100,
          skip503Retry: true,
        },
        async () => {
          attempts++;
          throw new Error("SERVER_ERROR_503 overloaded");
        }
      )
    ).rejects.toThrow(/503/);

    expect(attempts).toBe(1);
    expect(sleepSpy).not.toHaveBeenCalled();
    sleepSpy.mockRestore();
    globalProviderLimiter.reset();
  });
});
