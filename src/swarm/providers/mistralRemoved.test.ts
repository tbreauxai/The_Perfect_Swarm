import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ProviderRegistry,
  isRemovedProvider,
  NO_REMAINING_PROVIDER_OUTCOME,
} from "./registry.ts";
import { Agent } from "../agent.ts";
import { SwarmContext } from "../context.ts";
import { resolveProvider } from "../engine/utils.ts";
import {
  MANAGER_CHAIN,
  buildManagerChain,
  buildAnalystPool,
} from "../engine/managerChain.ts";
import { resolveSwarmAgents } from "../engine/agentResolution.ts";
import { buildDefaultAgents } from "../morning/index.ts";
import {
  applyMorningProviderPolicy,
  MORNING_POOL_PROVIDERS,
  MORNING_NO_GROQ_SEAT_REPLACEMENTS,
  MORNING_NO_GROQ_JUDGE_REPLACEMENTS,
} from "../engine/morningProviders.ts";
import { triggerOfflineFailureReflection } from "../feedback/offlineReflection.ts";
import { globalProviderLimiter } from "./limiter.ts";

describe("Mistral removed from provider roster; Cohere stays morning manager", () => {
  beforeEach(() => {
    globalProviderLimiter.reset();
    vi.stubEnv("MISTRAL_API_KEY", "legacy-mistral-key");
    vi.stubEnv("COHERE_API_KEY", "co-key");
    vi.stubEnv("GEMINI_API_KEY", "g-key");
    vi.stubEnv("GROQ_API_KEY", "gsk-key");
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-v1-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
    vi.restoreAllMocks();
  });

  it("registry never lists, gets, or registers Mistral", () => {
    expect(ProviderRegistry.list()).not.toContain("mistral");
    expect(isRemovedProvider("mistral")).toBe(true);
    expect(isRemovedProvider("MISTRAL")).toBe(true);
    expect(() => ProviderRegistry.get("mistral")).toThrow(
      new RegExp(NO_REMAINING_PROVIDER_OUTCOME),
    );
    expect(() =>
      ProviderRegistry.register({
        providerName: "mistral",
        async call() {
          return "{}";
        },
      } as any),
    ).toThrow(/removed/i);
  });

  it("never resolves a seat, fallback, manager chain, or morning pool to Mistral", () => {
    expect(MANAGER_CHAIN.map((entry) => entry.provider)).not.toContain("mistral");
    expect(buildManagerChain().map((entry) => entry.provider)).not.toContain(
      "mistral",
    );

    expect(MORNING_POOL_PROVIDERS).not.toContain("mistral");
    expect(
      MORNING_NO_GROQ_SEAT_REPLACEMENTS.map((entry) => entry.provider),
    ).not.toContain("mistral");
    expect(
      MORNING_NO_GROQ_JUDGE_REPLACEMENTS.map((entry) => entry.provider),
    ).not.toContain("mistral");

    const pool = buildAnalystPool(
      ["mistral", "cohere"] as any,
      { cohereApiKey: "co-key" } as any,
      [
        {
          id: "a1",
          role: "Legacy Mistral Seat",
          provider: "mistral",
          model: "mistral-small-latest",
        },
        {
          id: "a2",
          role: "Cohere Seat",
          provider: "cohere",
          model: "command-a-03-2025",
        },
      ] as any,
    );
    expect(pool.map((entry) => entry.provider)).not.toContain("mistral");
    expect(pool.map((entry) => entry.provider)).toContain("cohere");

    expect(
      resolveProvider("mistral", { mistralApiKey: "legacy-mistral-key" } as any).key,
    ).toBe("");
    // Even with MISTRAL_API_KEY set in the environment, a removed provider never resolves.
    expect(process.env.MISTRAL_API_KEY).toBe("legacy-mistral-key");
    expect(resolveProvider("mistral", undefined as any).key).toBe("");
    expect(resolveProvider("MISTRAL", undefined as any).key).toBe("");

    expect(() =>
      resolveSwarmAgents(
        {
          cohereApiKey: "co-key",
          agents: [
            {
              id: "manager",
              role: "Manager Node",
              provider: "cohere",
              model: "command-a-03-2025",
            },
            {
              id: "a1",
              role: "Legacy Mistral Seat",
              provider: "mistral",
              model: "mistral-small-latest",
            },
          ],
        } as any,
        undefined,
      ),
    ).toThrow(/no_remaining_provider: all analyst seats used removed providers/);

    expect(() =>
      resolveSwarmAgents(
        {
          agents: [
            {
              id: "manager",
              role: "Manager Node",
              provider: "mistral",
              model: "mistral-small-latest",
            },
          ],
        } as any,
        undefined,
      ),
    ).toThrow(new RegExp(NO_REMAINING_PROVIDER_OUTCOME));

    const resolved = resolveSwarmAgents(
      {
        cohereApiKey: "co-key",
        agents: [
          {
            id: "manager",
            role: "Manager Node",
            provider: "cohere",
            model: "command-a-03-2025",
          },
          {
            id: "a1",
            role: "Legacy Mistral Seat",
            provider: "mistral",
            model: "mistral-small-latest",
          },
          {
            id: "a2",
            role: "Market Analyst",
            provider: "cohere",
            model: "command-a-03-2025",
          },
        ],
      } as any,
      undefined,
    );
    expect(resolved.managerAgent.provider).toBe("cohere");
    for (const seat of [resolved.managerAgent, ...resolved.analysts]) {
      expect(String(seat.provider)).not.toBe("mistral");
      for (const fallback of seat.getFallbacks()) {
        expect(String(fallback.provider)).not.toBe("mistral");
      }
    }

    const morningPlan = applyMorningProviderPolicy(
      [
        {
          id: "a2",
          role: "Market Proposer",
          provider: "mistral",
          model: "mistral-small-latest",
        },
        {
          id: "manager",
          role: "GodView Compiler",
          provider: "mistral",
          model: "mistral-small-latest",
        },
      ],
      {
        cohereApiKey: "co-key",
        geminiApiKey: "g-key",
        groqApiKey: "gsk-key",
      } as any,
    );
    expect(morningPlan.length).toBeGreaterThan(0);
    expect(morningPlan.some((seat) => String(seat.provider) === "mistral")).toBe(
      false,
    );
  });

  it("a chain whose only remaining fallback was Mistral ends with named no_remaining_provider", async () => {
    ProviderRegistry.register({
      providerName: "gemini",
      async call() {
        throw new Error("Mock API Error (503): primary down");
      },
    } as any);

    const context = new SwarmContext();
    const agent = new Agent(
      "Manager Node",
      "gemini-3.5-flash-lite",
      "gemini",
      "g-key",
      undefined,
      [
        {
          provider: "mistral" as any,
          modelName: "mistral-small-latest",
          apiKey: "legacy-mistral-key",
        },
      ],
    );

    await expect(
      agent.run("Synthesize final board", context, {
        responseMimeType: "application/json",
        bypassCache: true,
      }),
    ).rejects.toMatchObject({ outcome: NO_REMAINING_PROVIDER_OUTCOME });

    const exhausted = context.events.find(
      (event) => event.action === "Provider Chain Exhausted",
    );
    expect(exhausted).toBeDefined();
    expect(exhausted?.output).toMatchObject({
      outcome: NO_REMAINING_PROVIDER_OUTCOME,
      removedProviders: ["mistral"],
      remainingProviders: 0,
    });

    const emptyChainContext = new SwarmContext();
    const forcedRemoved = new Agent(
      "Manager Node",
      "gemini-3.5-flash-lite",
      "gemini",
      "g-key",
    );
    await expect(
      forcedRemoved.run("Synthesize final board", emptyChainContext, {
        responseMimeType: "application/json",
        bypassCache: true,
        forceTarget: {
          provider: "mistral",
          modelName: "mistral-small-latest",
          apiKey: "legacy-mistral-key",
        },
      } as any),
    ).rejects.toMatchObject({ outcome: NO_REMAINING_PROVIDER_OUTCOME });
    expect(
      emptyChainContext.events.some(
        (event) =>
          event.action === "Provider Chain Exhausted" &&
          (event.output as any)?.outcome === NO_REMAINING_PROVIDER_OUTCOME,
      ),
    ).toBe(true);

    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reflection = await triggerOfflineFailureReflection({
      workflowId: "wf-mistral-removed-reflection",
      originApp: "perfect-swarm",
      outcome: "loss",
      task: "Reflect on the removed fallback",
      reason: "No provider remained after Mistral removal",
      cortex: {
        upsertGradedLesson: vi.fn().mockResolvedValue("lesson-id"),
      } as any,
    });
    expect(reflection.providerOutcome).toBe(NO_REMAINING_PROVIDER_OUTCOME);
    expect(
      warn.mock.calls.some((call) =>
        String(call[0]).includes(NO_REMAINING_PROVIDER_OUTCOME),
      ),
    ).toBe(true);
  });

  it("Cohere still resolves as the morning manager whenever COHERE_API_KEY exists", () => {
    const defaults = buildDefaultAgents({ COHERE_API_KEY: "co-key" });
    expect(defaults).toEqual([
      {
        id: "manager",
        role: "GodView Compiler",
        provider: "cohere",
        model: "command-a-03-2025",
      },
    ]);

    expect(
      resolveProvider("cohere", { cohereApiKey: "co-key" } as any).key,
    ).toBe("co-key");

    const plan = applyMorningProviderPolicy(defaults, {
      responseSchema: "morning_judge",
      cohereApiKey: "co-key",
      geminiApiKey: "g-key",
      groqApiKey: "gsk-key",
      openRouterApiKey: "sk-or-v1-key",
    } as any);
    expect(plan.find((seat) => seat.id === "manager")).toMatchObject({
      provider: "cohere",
      model: "command-a-03-2025",
    });

    const resolved = resolveSwarmAgents(
      {
        responseSchema: "morning_judge",
        cohereApiKey: "co-key",
        geminiApiKey: "g-key",
        agents: [
          ...defaults,
          {
            id: "a1",
            role: "Quant Proposer",
            provider: "gemini",
            model: "gemini-3.1-flash-lite",
          },
        ],
      } as any,
      undefined,
    );
    expect(resolved.managerAgent.provider).toBe("cohere");
    expect(resolved.managerAgent.modelName).toBe("command-a-03-2025");
    expect(resolved.managerAgent.getPrimaryCredential().apiKey).toBe("co-key");
  });
});
