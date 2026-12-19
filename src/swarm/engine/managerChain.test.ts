import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  buildManagerChain,
  buildAnalystPool,
  mergeFallbacks,
  MANAGER_CHAIN,
} from "./managerChain.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";
import { DEFAULT_PROVIDER_MODELS } from "../agent.ts";
import { resolveSwarmAgents } from "./agentResolution.ts";

const ids = (list: Array<{ provider: any; modelName?: string }>) =>
  list.map((c) => `${c.provider}:${c.modelName}`);

describe("MANAGER_CHAIN + analyst pool (PS3)", () => {
  beforeEach(() => {
    globalProviderLimiter.reset();
    vi.stubEnv("GITHUB_TOKEN", "ghp_test_token"); // set on purpose: github must never appear (retired 2026-07-30)
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "cf-test-token");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "cf-test-acct");
    vi.stubEnv("NVIDIA_API_KEY", "nvapi-test-key");
    vi.stubEnv("GEMINI_API_KEY", "gemini-test-key");
    vi.stubEnv("MISTRAL_API_KEY", "mistral-test-key");
    vi.stubEnv("COHERE_API_KEY", "cohere-test-key");
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key");
    vi.stubEnv("OPENROUTER_API_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
  });

  it("MANAGER_CHAIN follows S2 non-Google-first order (cloudflare -> groq -> nvidia -> gemini, no github)", () => {
    expect(MANAGER_CHAIN.map((e) => `${e.provider}:${e.model}`)).toEqual([
      "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "groq:openai/gpt-oss-120b",
      "groq:openai/gpt-oss-20b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "gemini:gemini-3.5-flash-lite",
      "cohere:command-a-03-2025",
      "mistral:mistral-small-latest",
      "groq:qwen/qwen3.8-27b",
    ]);
    expect(MANAGER_CHAIN.some((e) => String(e.provider) === "github")).toBe(
      false,
    );
  });

  it("L48: manager fallback chain includes Groq gpt-oss-120b as the first Groq fallback", () => {
    const managerModels = MANAGER_CHAIN.map((e) => `${e.provider}:${e.model}`);
    expect(managerModels).toContain("groq:openai/gpt-oss-120b");
    expect(managerModels.find((m) => m.startsWith("groq:"))).toBe(
      "groq:openai/gpt-oss-120b",
    );
    const chain = ids(buildManagerChain());
    expect(chain).toContain("groq:openai/gpt-oss-120b");
    expect(chain.indexOf("groq:openai/gpt-oss-120b")).toBeLessThan(
      chain.indexOf("groq:qwen/qwen3.8-27b"),
    );
    expect(chain.indexOf("groq:openai/gpt-oss-120b")).toBeLessThan(
      chain.indexOf("groq:openai/gpt-oss-20b"),
    );
  });

  it("spreads single-slot groq entries across available providers and only uses entries with a server key", () => {
    expect(ids(buildManagerChain())).toEqual([
      "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "groq:openai/gpt-oss-120b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "groq:openai/gpt-oss-20b",
      "gemini:gemini-3.5-flash-lite",
      "cohere:command-a-03-2025",
      "mistral:mistral-small-latest",
      "groq:qwen/qwen3.8-27b",
    ]);
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    expect(buildManagerChain().map((c) => c.provider)).toEqual([
      "groq",
      "nvidia",
      "groq",
      "cohere",
      "mistral",
      "groq",
    ]);
  });

  it("skips providers whose circuit is open and models marked dead", () => {
    globalProviderLimiter.recordFailure(
      "gemini",
      "gemini-3.5-flash-lite",
      "Gemini API Error (404): NOT_FOUND model",
    );
    expect(ids(buildManagerChain())).toEqual([
      "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "groq:openai/gpt-oss-120b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "groq:openai/gpt-oss-20b",
      "cohere:command-a-03-2025",
      "mistral:mistral-small-latest",
      "groq:qwen/qwen3.8-27b",
    ]);
    globalProviderLimiter.recordFailure(
      "groq",
      "qwen/qwen3.8-27b",
      "Groq API Error (404): model not found",
    );
    expect(ids(buildManagerChain())).toEqual([
      "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "groq:openai/gpt-oss-120b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "groq:openai/gpt-oss-20b",
      "cohere:command-a-03-2025",
      "mistral:mistral-small-latest",
    ]);
  });

  it("excludes the manager's own provider+model while keeping same-provider siblings", () => {
    const chain = buildManagerChain(undefined, {
      provider: "groq",
      model: "qwen/qwen3.8-27b",
    });
    expect(ids(chain)).toEqual([
      "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "groq:openai/gpt-oss-120b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "groq:openai/gpt-oss-20b",
      "gemini:gemini-3.5-flash-lite",
      "cohere:command-a-03-2025",
      "mistral:mistral-small-latest",
    ]);
    const noGroq = buildManagerChain(undefined, { provider: "groq" });
    expect(noGroq.map((c) => c.provider)).toEqual([
      "cloudflare",
      "nvidia",
      "gemini",
      "cohere",
      "mistral",
    ]);
  });

  it("analyst pool only includes providers the user put on a seat (env key alone is not a selection)", () => {
    const pool = buildAnalystPool(
      ["gemini", "openrouter", "groq", "mistral"] as any,
      {} as any,
      [
        {
          id: "a1",
          role: "Analyst",
          provider: "groq",
          model: "openai/gpt-oss-20b",
        } as any,
      ],
    );
    expect(pool.map((p) => p.provider)).toEqual(["groq"]);
    expect(pool.find((p) => p.provider === "groq")?.modelName).toBe(
      "openai/gpt-oss-20b",
    );
    const multi = buildAnalystPool(
      ["gemini", "groq", "mistral"] as any,
      {} as any,
      [
        { id: "g", role: "A", provider: "gemini", model: "gemini-2.5-flash" } as any,
        { id: "q", role: "B", provider: "groq", model: "openai/gpt-oss-20b" } as any,
        { id: "m", role: "C", provider: "mistral", model: "mistral-small-latest" } as any,
      ],
    );
    expect(multi.map((p) => p.provider)).toEqual(["gemini", "groq", "mistral"]);
  });

  it("morning runs never borrow from the global analyst pool (chat runs do, and never from github)", () => {
    const agents = [
      {
        id: "manager",
        role: "Manager Node",
        provider: "ps-ok-mock",
        apiKey: "k-mgr",
        model: "mock-mgr",
      },
      {
        id: "a1",
        role: "Analyst",
        provider: "ps-ok-mock",
        apiKey: "k-a1",
        model: "mock-a1",
      },
    ];
    const morning = resolveSwarmAgents(
      { responseSchema: "morning_judge", agents } as any,
      undefined,
    );
    expect(morning.analysts[0]?.getFallbacks()).toEqual([]);

    const chat = resolveSwarmAgents({ agents } as any, undefined);
    // ps-ok-mock seats only → pool empty (env keys alone are not a selection after #143).
    expect(chat.analysts[0]?.getFallbacks().map((f) => f.provider)).toEqual([]);
    expect(
      chat.managerAgent.getFallbacks().map((f) => String(f.provider)),
    ).not.toContain("github");

    // Morning still keeps seat-model fallbacks (pre-PS3 behavior): a keyed provider that has a seat in the run.
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    vi.stubEnv("NVIDIA_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("COHERE_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    const morningWithSeat = resolveSwarmAgents(
      {
        responseSchema: "morning_judge",
        agents: [
          ...agents,
          {
            id: "g1",
            role: "Groq Seat",
            provider: "groq",
            model: "openai/gpt-oss-20b",
          },
        ],
      } as any,
      undefined,
    );
    expect(
      morningWithSeat.analysts[0]?.getFallbacks()
        .map((f) => `${f.provider}:${f.modelName}`),
    ).toEqual(["groq:openai/gpt-oss-20b"]);
  });

  it("L43: chat analyst pool adds server-keyed NVIDIA Super + Cloudflare safety fallbacks without changing seat models", () => {
    const agents = [
      { id: "manager", role: "Manager Node", provider: "gemini", model: "gemini-3.5-flash-lite" },
      { id: "a1", role: "Quant Proposer", provider: "gemini", model: "gemini-3.5-flash-lite" },
      { id: "a2", role: "Market Proposer", provider: "groq", model: "openai/gpt-oss-120b" },
    ];
    const pool = buildAnalystPool(
      ["gemini", "openrouter", "groq", "mistral", "nvidia", "cloudflare"] as any,
      {} as any,
      agents as any,
    );
    expect(ids(pool)).toContain("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(ids(pool)).toContain("cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(ids(pool)).toContain("gemini:gemini-3.5-flash-lite");
    expect(ids(pool)).toContain("groq:openai/gpt-oss-120b");
    expect(ids(pool)).not.toContain("github");

    const resolved = resolveSwarmAgents({ agents } as any, undefined);
    const a1 = resolved.analysts.find((a) => a.id === "a1")!;
    const a2 = resolved.analysts.find((a) => a.id === "a2")!;
    expect(a1.provider).toBe("gemini");
    expect(a1.modelName).toBe("gemini-3.5-flash-lite");
    expect(a2.provider).toBe("groq");
    expect(a2.modelName).toBe("openai/gpt-oss-120b");
    for (const seat of [a1, a2]) {
      const chain = ids(seat.getFallbacks());
      expect(chain).toContain("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
      expect(chain).toContain("cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    }
  });

  it("L43b: default a1 runs non-Gemini safety fallbacks before automatic Gemini siblings", () => {
    const agents = [
      { id: "manager", role: "Manager Node", provider: "gemini", model: "gemini-3.5-flash-lite" },
      { id: "a1", role: "Quant Proposer", provider: "gemini", model: "gemini-3.5-flash-lite" },
      { id: "a2", role: "Market Proposer", provider: "groq", model: "openai/gpt-oss-120b" },
    ];
    const resolved = resolveSwarmAgents({ agents } as any, undefined);
    const a1 = resolved.analysts.find((a) => a.id === "a1")!;
    expect(a1.provider).toBe("gemini");
    expect(a1.modelName).toBe("gemini-3.5-flash-lite");

    const chain = ids(a1.getFallbacks());
    const nvidiaIdx = chain.indexOf("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
    const cloudflareIdx = chain.indexOf("cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    const hydrogenIdx = chain.indexOf("gemini:gemini-4-hydrogen");
    const flash38Idx = chain.indexOf("gemini:gemini-3.8-flash");
    expect(nvidiaIdx).toBeGreaterThanOrEqual(0);
    expect(cloudflareIdx).toBeGreaterThanOrEqual(0);
    expect(hydrogenIdx).toBeGreaterThanOrEqual(0);
    expect(flash38Idx).toBeGreaterThanOrEqual(0);
    expect(nvidiaIdx).toBeLessThan(hydrogenIdx);
    expect(nvidiaIdx).toBeLessThan(flash38Idx);
    expect(cloudflareIdx).toBeLessThan(hydrogenIdx);
    expect(cloudflareIdx).toBeLessThan(flash38Idx);
    const groqIdx = chain.findIndex((key) => key.startsWith("groq:"));
    if (groqIdx >= 0) {
      expect(groqIdx).toBeLessThan(hydrogenIdx);
      expect(groqIdx).toBeLessThan(flash38Idx);
    }
  });

  it("mergeFallbacks de-duplicates provider+model, keeping the first", () => {
    const merged = mergeFallbacks(
      [{ provider: "gemini", modelName: "a", apiKey: "k" } as any],
      [
        { provider: "gemini", modelName: "a", apiKey: "k2" } as any,
        { provider: "groq", modelName: "b", apiKey: "k3" } as any,
      ],
    );
    expect(
      merged.map((m) => `${m.provider}:${m.modelName}:${m.apiKey}`),
    ).toEqual(["gemini:a:k", "groq:b:k3"]);
  });

  it("preserves user-configured primary seat models unchanged in resolveSwarmAgents()", () => {
    const resolved = resolveSwarmAgents(
      {
        agents: [
          { id: "a1", role: "Quant Proposer", provider: "gemini", model: "gemini-4-hydrogen" },
          { id: "a2", role: "Market Analyst", provider: "nvidia", model: "nvidia/nemotron-3.5-super-vl-120b-a12b" },
          { id: "critic", role: "Verification Critic", provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
          { id: "manager", role: "Manager Node", provider: "groq", model: "openai/gpt-oss-120b" },
        ],
      } as any,
      undefined,
    );
    expect(resolved.analysts.find((a) => a.id === "a1")?.provider).toBe("gemini");
    expect(resolved.analysts.find((a) => a.id === "a1")?.modelName).toBe("gemini-4-hydrogen");
    expect(resolved.analysts.find((a) => a.id === "a2")?.provider).toBe("nvidia");
    expect(resolved.analysts.find((a) => a.id === "a2")?.modelName).toBe("nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(resolved.dedicatedCriticAgent?.provider).toBe("cloudflare");
    expect(resolved.dedicatedCriticAgent?.modelName).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(resolved.managerAgent.provider).toBe("groq");
    expect(resolved.managerAgent.modelName).toBe("openai/gpt-oss-120b");
  });

  it("L39b/L48: prefers Groq gpt-oss-120b over qwen for critic fallbacks and manager chain includes it", () => {
    const resolved = resolveSwarmAgents(
      {
        agents: [
          { id: "manager", role: "Manager Node", provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
          { id: "a1", role: "Quant Proposer", provider: "gemini", model: "gemini-4-hydrogen" },
          { id: "a2", role: "Market Analyst", provider: "groq", model: "openai/gpt-oss-120b" },
          { id: "critic", role: "Verification Critic", provider: "nvidia", model: "nvidia/nemotron-3.5-super-vl-120b-a12b" },
        ],
      } as any,
      undefined,
    );
    const fallbacks = ids(resolved.dedicatedCriticAgent!.getFallbacks());
    const idx120b = fallbacks.indexOf("groq:openai/gpt-oss-120b");
    const idxQwen = fallbacks.indexOf("groq:qwen/qwen3.8-27b");
    expect(idx120b).toBeGreaterThanOrEqual(0);
    expect(idxQwen).toBeGreaterThanOrEqual(0);
    expect(idx120b).toBeLessThan(idxQwen);

    const noRoster120b = resolveSwarmAgents(
      {
        agents: [
          { id: "manager", role: "Manager Node", provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
          { id: "a2", role: "Market Analyst", provider: "groq", model: "qwen/qwen3.8-27b" },
          { id: "critic", role: "Verification Critic", provider: "nvidia", model: "nvidia/nemotron-3.5-super-vl-120b-a12b" },
        ],
      } as any,
      undefined,
    );
    const noRosterFallbacks = ids(noRoster120b.dedicatedCriticAgent!.getFallbacks());
    expect(noRosterFallbacks).toContain("groq:openai/gpt-oss-120b");
    expect(noRosterFallbacks.indexOf("groq:openai/gpt-oss-120b")).toBeLessThan(
      noRosterFallbacks.indexOf("groq:qwen/qwen3.8-27b"),
    );
  });

  it("skips cooled-down and billing-blocked candidates in mergeFallbacks and buildManagerChain without stacking consecutive groq hops", () => {
    globalProviderLimiter.recordFailure(
      "cloudflare",
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "Cloudflare API Error (403): Forbidden",
    );
    globalProviderLimiter.openModelCooldown(
      "groq",
      "qwen/qwen3.8-27b",
      60_000,
      "[COOLDOWN_SKIP] timeout",
    );

    const chain = buildManagerChain();
    expect(ids(chain)).toEqual([
      "groq:openai/gpt-oss-120b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "groq:openai/gpt-oss-20b",
      "gemini:gemini-3.5-flash-lite",
      "cohere:command-a-03-2025",
      "mistral:mistral-small-latest",
    ]);

    const merged = mergeFallbacks(
      [
        { provider: "cloudflare", modelName: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", apiKey: "k1" } as any,
        { provider: "groq", modelName: "qwen/qwen3.8-27b", apiKey: "k2" } as any,
        { provider: "groq", modelName: "openai/gpt-oss-20b", apiKey: "k3" } as any,
        { provider: "groq", modelName: "llama-3.3-70b-versatile", apiKey: "k4" } as any,
        { provider: "nvidia", modelName: "nvidia/nemotron-3.5-lightning-30b-a3b", apiKey: "k5" } as any,
      ],
    );
    expect(ids(merged)).toEqual([
      "groq:openai/gpt-oss-20b",
      "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      "groq:llama-3.3-70b-versatile",
    ]);
  });
});
