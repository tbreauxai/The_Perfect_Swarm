import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  applyMorningProviderPolicy,
  buildMorningSeatPlan,
  MORNING_GROQ_JUDGE_MODEL,
  MORNING_NO_GROQ_JUDGE_REPLACEMENTS,
  MORNING_NO_GROQ_SEAT_REPLACEMENTS,
  MORNING_NVIDIA_MODEL,
  MORNING_POOL_PROVIDERS,
} from "./morningProviders.ts";
import { buildDefaultAgents, runMorningSlate } from "../morning/index.ts";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { globalSemanticCache } from "../cache.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";

const ALL = {
  GEMINI_API_KEY: "g-key",
  GROQ_API_KEY: "gsk-key",
  OPENROUTER_API_KEY: "sk-or-v1-key",
  MISTRAL_API_KEY: "m-key",
};
const settingsFor = (env: Record<string, string>) =>
  ({
    responseSchema: "morning_judge",
    geminiApiKey: env.GEMINI_API_KEY,
    groqApiKey: env.GROQ_API_KEY,
    openRouterApiKey: env.OPENROUTER_API_KEY,
    mistralApiKey: env.MISTRAL_API_KEY,
    cohereApiKey: env.COHERE_API_KEY,
  }) as any;
const seats = (agents: any[]) =>
  agents.map((a) => `${a.id}:${a.provider}/${a.model}`);

describe("morning provider policy (non-Groq primary, Groq last-resort fallback)", () => {
  beforeEach(() => {
    for (const k of [
      "GEMINI_API_KEY",
      "GROQ_API_KEY",
      "OPENROUTER_API_KEY",
      "MISTRAL_API_KEY",
      "COHERE_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "NVIDIA_API_KEY",
    ])
      vi.stubEnv(k, "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("all 4 standard keys (no CF/NV): manager keeps Mistral and critic uses Groq last-resort", () => {
    const out = applyMorningProviderPolicy(
      buildDefaultAgents(ALL),
      settingsFor(ALL),
    );
    expect(seats(out)).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "a2:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "critic:groq/openai/gpt-oss-20b",
      "manager:mistral/mistral-small-latest",
    ]);
    expect(new Set(out.map((a) => `${a.provider}/${a.model}`)).size).toBe(out.length);
    expect(out.filter((a) => a.provider === "groq").map((a) => a.id)).toEqual(["critic"]);
  });

  it("no Groq key: critic uses OpenRouter and manager rotates to Mistral for a distinct model", () => {
    const env = {
      GEMINI_API_KEY: "g",
      OPENROUTER_API_KEY: "sk-or-v1-x",
      MISTRAL_API_KEY: "m",
    };
    expect(
      seats(
        applyMorningProviderPolicy(buildDefaultAgents(env), settingsFor(env)),
      ),
    ).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "critic:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "manager:mistral/mistral-small-latest",
    ]);
  });

  it("OpenRouter + Gemini only: critic uses OpenRouter; OpenRouter only: critic uses OpenRouter", () => {
    const env1 = { GEMINI_API_KEY: "g", OPENROUTER_API_KEY: "sk-or-v1-x" };
    expect(
      seats(
        applyMorningProviderPolicy(buildDefaultAgents(env1), settingsFor(env1)),
      ),
    ).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "critic:openrouter/meta-llama/llama-3.3-70b-instruct:free",
    ]);
    const env2 = { OPENROUTER_API_KEY: "sk-or-v1-x" };
    expect(
      seats(
        applyMorningProviderPolicy(buildDefaultAgents(env2), settingsFor(env2)),
      ),
    ).toEqual(["critic:openrouter/meta-llama/llama-3.3-70b-instruct:free"]);
  });

  it("Groq-only key falls back to Groq as last resort", () => {
    const env = { GROQ_API_KEY: "gsk-x" };
    expect(
      seats(
        applyMorningProviderPolicy(buildDefaultAgents(env), settingsFor(env)),
      ),
    ).toEqual(["a2:groq/openai/gpt-oss-20b"]);
  });

  it("L73: distinct seats get distinct provider/models when all free providers are available", () => {
    const env = {
      ...ALL,
      CLOUDFLARE_API_TOKEN: "cf-tok",
      CLOUDFLARE_ACCOUNT_ID: "cf-acct",
      NVIDIA_API_KEY: "nv-key",
    };
    const settings = {
      ...settingsFor(env),
      cloudflareApiToken: env.CLOUDFLARE_API_TOKEN,
      cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID,
      nvidiaApiKey: env.NVIDIA_API_KEY,
    } as any;
    const out = applyMorningProviderPolicy(buildDefaultAgents(env), settings);
    expect(seats(out)).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "a2:cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      `critic:nvidia/${MORNING_NVIDIA_MODEL}`,
      "manager:mistral/mistral-small-latest",
    ]);
    expect(new Set(out.map((a) => `${a.provider}/${a.model}`)).size).toBe(out.length);
    expect(out.some((a) => a.provider === "groq")).toBe(false);
  });

  it("L73: unavailable providers fall to different next providers instead of one shared model", () => {
    const env = {
      OPENROUTER_API_KEY: "sk-or-v1-x",
      MISTRAL_API_KEY: "m-key",
      GEMINI_API_KEY: "g-key",
    };
    const agents = [
      { id: "a2", role: "Market Proposer", provider: "groq", model: "openai/gpt-oss-120b" },
      { id: "critic", role: "Risk Critic", provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
      { id: "manager", role: "GodView Compiler", provider: "mistral", model: "mistral-small-latest" },
    ];
    const out = applyMorningProviderPolicy(agents, settingsFor(env));
    expect(seats(out)).toEqual([
      "a2:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "critic:gemini/gemini-3.1-flash-lite",
      "manager:mistral/mistral-small-latest",
    ]);
    expect(new Set(out.map((a) => `${a.provider}/${a.model}`)).size).toBe(out.length);
  });

  it("L73: duplicate assignments are prevented across kept and replacement seats", () => {
    const env = {
      GEMINI_API_KEY: "g-key",
      OPENROUTER_API_KEY: "sk-or-v1-x",
      MISTRAL_API_KEY: "m-key",
    };
    const agents = [
      { id: "a1", role: "Quant Proposer", provider: "gemini", model: "gemini-3.1-flash-lite" },
      { id: "a2", role: "Market Proposer", provider: "gemini", model: "gemini-3.1-flash-lite" },
      { id: "critic", role: "Risk Critic", provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
    ];
    const out = applyMorningProviderPolicy(agents, settingsFor(env));
    expect(seats(out)).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "a2:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "critic:mistral/mistral-small-latest",
    ]);
    expect(new Set(out.map((a) => `${a.provider}/${a.model}`)).size).toBe(out.length);
  });

  it("L81: morning seat and judge plans have no retired NVIDIA 410 model and use the live NVIDIA model", () => {
    const retiredModelIds = ["meta/llama-3.3-70b-instruct"];
    expect(MORNING_NVIDIA_MODEL).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
    const nvidiaModels = [
      ...MORNING_NO_GROQ_SEAT_REPLACEMENTS,
      ...MORNING_NO_GROQ_JUDGE_REPLACEMENTS,
    ]
      .filter((r) => r.provider === "nvidia")
      .map((r) => r.model);
    expect(nvidiaModels).toEqual([MORNING_NVIDIA_MODEL, MORNING_NVIDIA_MODEL]);
    for (const retired of retiredModelIds) {
      expect(nvidiaModels).not.toContain(retired);
    }

    const settings = {
      responseSchema: "morning_judge",
      nvidiaApiKey: "nv-key",
      openRouterApiKey: "sk-or-v1-x",
      mistralApiKey: "m-key",
    } as any;
    const agents = [
      { id: "a2", role: "Market Proposer", provider: "groq", model: "openai/gpt-oss-120b" },
      { id: "critic", role: "Risk Critic", provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
      { id: "manager", role: "GodView Compiler", provider: "groq", model: "openai/gpt-oss-120b" },
    ];
    const out = applyMorningProviderPolicy(agents, settings);
    expect(seats(out)).toEqual([
      `a2:nvidia/${MORNING_NVIDIA_MODEL}`,
      "critic:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "manager:mistral/mistral-small-latest",
    ]);
    for (const retired of retiredModelIds) {
      expect(out.some((a) => a.model === retired)).toBe(false);
    }

    const judgePlan = applyMorningProviderPolicy(
      [{ id: "manager", role: "GodView Compiler", provider: "groq", model: "openai/gpt-oss-120b" }],
      { responseSchema: "morning_judge", nvidiaApiKey: "nv-key" } as any,
    );
    expect(seats(judgePlan)).toEqual([`manager:nvidia/${MORNING_NVIDIA_MODEL}`]);
    for (const retired of retiredModelIds) {
      expect(judgePlan.some((a) => a.model === retired)).toBe(false);
    }
  });

  it("L82: Cohere joins the morning roster after OpenRouter and ahead of Mistral with command-a-03-2025", () => {
    expect(MORNING_POOL_PROVIDERS.indexOf("cohere")).toBeGreaterThan(
      MORNING_POOL_PROVIDERS.indexOf("openrouter"),
    );
    expect(MORNING_POOL_PROVIDERS.indexOf("cohere")).toBeLessThan(
      MORNING_POOL_PROVIDERS.indexOf("mistral"),
    );
    expect(MORNING_POOL_PROVIDERS[MORNING_POOL_PROVIDERS.length - 1]).toBe("groq");
    for (const list of [MORNING_NO_GROQ_SEAT_REPLACEMENTS, MORNING_NO_GROQ_JUDGE_REPLACEMENTS]) {
      expect(list.find((r) => r.provider === "cohere")?.model).toBe("command-a-03-2025");
    }

    const env = { GEMINI_API_KEY: "g-key", COHERE_API_KEY: "co-key" };
    const settings = { responseSchema: "morning_judge", geminiApiKey: "g-key", cohereApiKey: "co-key" } as any;
    const out = applyMorningProviderPolicy(
      [
        { id: "a2", role: "Market Proposer", provider: "groq", model: "openai/gpt-oss-120b" },
        { id: "manager", role: "GodView Compiler", provider: "groq", model: "openai/gpt-120b" },
      ],
      settings,
    );
    expect(seats(out)).toEqual([
      "a2:cohere/command-a-03-2025",
      "manager:gemini/gemini-3.1-flash-lite",
    ]);
    expect(new Set(out.map((a) => `${a.provider}/${a.model}`)).size).toBe(out.length);
    expect(out.some((a) => a.provider === "groq")).toBe(false);
    expect(env.COHERE_API_KEY).toBe("co-key");

    expect(buildDefaultAgents({ COHERE_API_KEY: "co-key" })).toEqual([
      { id: "manager", role: "GodView Compiler", provider: "cohere", model: "command-a-03-2025" },
    ]);
  });

  it("L84: morning plan uses the manager seat and keeps Cohere ahead of Mistral in pool order", () => {
    const expectedOrder = [
      "cloudflare",
      "nvidia",
      "openrouter",
      "cohere",
      "mistral",
      "gemini",
      "groq",
    ];
    expect(MORNING_POOL_PROVIDERS).toEqual(expectedOrder);
    expect(MORNING_NO_GROQ_SEAT_REPLACEMENTS.map((r) => r.provider)).toEqual(expectedOrder);
    expect(MORNING_NO_GROQ_JUDGE_REPLACEMENTS.map((r) => r.provider)).toEqual(expectedOrder);

    const fullEnv = {
      ...ALL,
      COHERE_API_KEY: "co-key",
      CLOUDFLARE_API_TOKEN: "cf-tok",
      CLOUDFLARE_ACCOUNT_ID: "cf-acct",
      NVIDIA_API_KEY: "nv-key",
    };
    const fullSettings = {
      ...settingsFor(fullEnv),
      cloudflareApiToken: fullEnv.CLOUDFLARE_API_TOKEN,
      cloudflareAccountId: fullEnv.CLOUDFLARE_ACCOUNT_ID,
      nvidiaApiKey: fullEnv.NVIDIA_API_KEY,
    } as any;
    const out = applyMorningProviderPolicy(buildDefaultAgents(fullEnv), fullSettings);
    expect(seats(out)).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "a2:cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      `critic:nvidia/${MORNING_NVIDIA_MODEL}`,
      "manager:cohere/command-a-03-2025",
    ]);
    expect(out.find((a) => a.id === "manager")).toMatchObject({
      provider: "cohere",
      model: "command-a-03-2025",
    });
    expect(new Set(out.map((a) => `${a.provider}/${a.model}`)).size).toBe(out.length);

    const noMistral = {
      GEMINI_API_KEY: "g-key",
      GROQ_API_KEY: "gsk-key",
      OPENROUTER_API_KEY: "sk-or-v1-key",
      COHERE_API_KEY: "co-key",
    };
    const noMistralSettings = {
      responseSchema: "morning_judge",
      geminiApiKey: "g-key",
      groqApiKey: "gsk-key",
      openRouterApiKey: "sk-or-v1-key",
      cohereApiKey: "co-key",
    } as any;
    expect(buildDefaultAgents(noMistral).find((a) => a.id === "manager")).toEqual({
      id: "manager",
      role: "GodView Compiler",
      provider: "cohere",
      model: "command-a-03-2025",
    });
    expect(seats(applyMorningProviderPolicy(buildDefaultAgents(noMistral), noMistralSettings))).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "a2:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "critic:groq/openai/gpt-oss-20b",
      "manager:cohere/command-a-03-2025",
    ]);

    const both = { ...ALL, COHERE_API_KEY: "co-key" };
    expect(seats(applyMorningProviderPolicy(buildDefaultAgents(both), settingsFor(both)))).toEqual([
      "a1:gemini/gemini-3.1-flash-lite",
      "a2:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "critic:mistral/mistral-small-latest",
      "manager:cohere/command-a-03-2025",
    ]);
  });

  it("L73: warns and assigns as designed when fewer distinct models than seats remain", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = { OPENROUTER_API_KEY: "sk-or-v1-x" };
    const agents = [
      { id: "a2", role: "Market Proposer", provider: "groq", model: "openai/gpt-oss-120b" },
      { id: "critic", role: "Risk Critic", provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free" },
    ];
    const out = buildMorningSeatPlan(agents, settingsFor(env));
    expect(out).toHaveLength(2);
    expect(seats(out)).toEqual([
      "a2:openrouter/meta-llama/llama-3.3-70b-instruct:free",
      "critic:openrouter/meta-llama/llama-3.3-70b-instruct:free",
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Fewer distinct provider\/model options than seats.*duplicates/),
    );
    warn.mockRestore();
  });
});

describe("morning run end to end: non-Groq primary with Groq last-resort fallback; AI Lab unchanged", () => {
  const calls: Array<{ provider: string; model: string; judge: boolean }> = [];
  let openrouterDown = false;

  function espnFetch(): typeof fetch {
    return vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes("/sports/football/nfl/")) {
        return new Response(
          JSON.stringify({
            events: [
              {
                id: "nfl-1",
                date: "2026-10-18T17:00:00Z",
                competitions: [
                  {
                    competitors: [
                      {
                        homeAway: "home",
                        team: { displayName: "Kansas City Chiefs" },
                      },
                      {
                        homeAway: "away",
                        team: { displayName: "Denver Broncos" },
                      },
                    ],
                    odds: [
                      { details: "KC -6.5", spread: -6.5, overUnder: 44.5 },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    }) as any;
  }

  beforeEach(() => {
    calls.length = 0;
    openrouterDown = false;
    globalSemanticCache.clear();
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    for (const k of [
      "GEMINI_API_KEY",
      "GROQ_API_KEY",
      "OPENROUTER_API_KEY",
      "MISTRAL_API_KEY",
      "COHERE_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "NVIDIA_API_KEY",
    ])
      vi.stubEnv(k, "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        throw new Error(`unexpected network call in test: ${url}`);
      }),
    );
    ProviderRegistry.list();
    for (const providerName of ["gemini", "groq", "openrouter", "mistral"]) {
      ProviderRegistry.register({
        providerName,
        async call(o: any) {
          const sys = String(o.systemInstruction || "");
          const judge =
            sys.includes("Morning Swarm Judge") ||
            sys.includes("Swarm Orchestrator");
          calls.push({ provider: providerName, model: o.modelName, judge });
          if (providerName === "openrouter" && openrouterDown)
            throw new Error("[RATE_LIMIT_429] OpenRouter rate limit");
          if (!judge)
            return JSON.stringify({
              insights: ["KC rested"],
              anomalies: [],
              summary: "lean KC",
            });
          if (sys.includes("Morning Swarm Judge")) {
            return JSON.stringify({
              likelyWinner: "Kansas City Chiefs",
              winProbHome: 0.66,
              winProbAway: 0.34,
              fairSpread: -6,
              fairTotal: 44,
              totalLean: "none",
              arguments: [],
              invalidationConditions: [],
            });
          }
          return JSON.stringify({
            ui_title: "Call",
            summary: "Lean KC.",
            components: [],
          });
        },
      } as any);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
  });

  it("all four standard keys: seats get distinct primaries and the judge runs on Mistral", async () => {
    const result = await runMorningSlate({
      dateInput: "2026-10-18",
      env: { ...ALL },
      fetchFn: espnFetch(),
    });
    expect(result.judged).toBe(1);
    expect(calls.find((c) => c.judge)).toMatchObject({
      provider: "mistral",
      model: "mistral-small-latest",
    });
    expect(
      calls.some(
        (c) =>
          !c.judge &&
          c.provider === "openrouter" &&
          c.model === "meta-llama/llama-3.3-70b-instruct:free",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          !c.judge &&
          c.provider === "groq" &&
          c.model === "openai/gpt-oss-20b",
      ),
    ).toBe(true);
    expect(calls.some((c) => !c.judge && c.provider === "mistral")).toBe(false);
  });

  it("OpenRouter down (429): OpenRouter seat fails over while the distinct judge still completes", async () => {
    openrouterDown = true;
    const result = await runMorningSlate({
      dateInput: "2026-10-18",
      env: { ...ALL },
      fetchFn: espnFetch(),
    });
    expect(result.judged).toBe(1);
    const judgeCalls = calls.filter((c) => c.judge);
    expect(judgeCalls[0]).toMatchObject({
      provider: "mistral",
      model: "mistral-small-latest",
    });
    expect(calls.some((c) => c.provider === "openrouter")).toBe(true);
    expect(calls.some((c) => !c.judge && c.provider !== "openrouter")).toBe(true);
  });

  it("AI Lab (no morning_judge) keeps its OpenRouter seat", async () => {
    await executeSwarmWorkflow({
      task: "Build a parlay",
      data: "id|event|pick\nR1|DEN @ KC|KC",
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: false,
      settings: {
        appId: "ailab-test",
        openRouterApiKey: ALL.OPENROUTER_API_KEY,
        geminiApiKey: ALL.GEMINI_API_KEY,
        disableFallback: true,
        agents: [
          {
            id: "manager",
            role: "Manager Node",
            provider: "gemini",
            model: "gemini-2.5-flash",
          },
          {
            id: "critic",
            role: "Risk Critic",
            provider: "openrouter",
            model: "nvidia/nemotron-3.5-lightning:free",
          },
        ],
      },
    } as any);
    expect(calls.some((c) => c.provider === "openrouter")).toBe(true);
  });
});
