import { describe, expect, it } from "vitest";
import {
  AUTH_FAILURE_REASON,
  BILLING_FAILURE_REASON,
  BREAKER_OPEN_MS,
  DAILY_CAP_REASON,
  LimiterSkipError,
  ProviderLimiter,
  RATE_LIMIT_COOLDOWN_MS,
  RATE_LIMIT_REASON,
  classifyAuthOrBillingFailure,
  classifyProviderError,
  getProviderRouteInfo,
} from "./limiter.ts";
import {
  getProviderDailyResetName,
  nextProviderDailyReset,
} from "../capabilityRegistry.ts";
import { ProviderRegistry } from "./registry.ts";

function makeClock(start: number) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
}

describe("provider quota accounting and dead routes", () => {
  it("stops calls before a low daily cap, records cap hits, and resets on the provider boundary", async () => {
    const start = Date.UTC(2026, 11, 21, 12, 0, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(
      {
        groq: {
          concurrency: 1,
          minSpacingMs: 0,
          tokensPerMinute: 10_000,
          requestsPerMinute: 10,
          requestsPerDay: 2,
        },
      },
      clock.now,
      clock.sleep,
    );
    let calls = 0;
    const ok = async () => {
      calls += 1;
      return "ok";
    };

    await expect(
      limiter.run({ provider: "groq", model: "openai/gpt-oss-120b", estTokens: 10 }, ok),
    ).resolves.toBe("ok");
    await expect(
      limiter.run({ provider: "groq", model: "openai/gpt-oss-20b", estTokens: 10 }, ok),
    ).resolves.toBe("ok");
    await expect(
      limiter.run({ provider: "groq", model: "openai/gpt-oss-20b", estTokens: 10 }, ok),
    ).rejects.toBeInstanceOf(LimiterSkipError);
    expect(calls).toBe(2);

    const skip = limiter.getSkipReason("groq", "openai/gpt-oss-20b");
    expect(skip).toContain(DAILY_CAP_REASON);
    expect(skip).toContain("provider requests/day cap reached (2/2");

    const entry = limiter.getProviderReport().providers.find((p) => p.provider === "groq");
    expect(entry).toBeDefined();
    expect(entry?.calls).toBe(2);
    expect(entry?.capHits).toBe(1);
    expect(entry?.dailyCapHits).toBe(1);
    expect(entry?.skipReason).toContain(DAILY_CAP_REASON);
    expect(entry?.dailyResetBoundary).toBe("groq_utc_midnight");

    clock.advance(nextProviderDailyReset("groq", start) - start + 1);
    await expect(
      limiter.run({ provider: "groq", model: "openai/gpt-oss-20b", estTokens: 10 }, ok),
    ).resolves.toBe("ok");
    expect(calls).toBe(3);
  });

  it("counts model requests per day separately from the provider counter", async () => {
    // Default Groq profile: provider 1,000 RPD, gpt-oss-120b model override 100 RPD.
    const start = Date.UTC(2026, 11, 21, 0, 0, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);
    const model = "openai/gpt-oss-120b";

    for (let i = 0; i < 100; i += 1) {
      clock.advance(61_000); // keep the provider RPM window clear while staying in one UTC day
      await expect(
        limiter.run({ provider: "groq", model, estTokens: 1 }, async () => "ok"),
      ).resolves.toBe("ok");
    }
    await expect(
      limiter.run({ provider: "groq", model, estTokens: 1 }, async () => "never"),
    ).rejects.toBeInstanceOf(LimiterSkipError);

    const skip = limiter.getSkipReason("groq", model);
    expect(skip).toContain(DAILY_CAP_REASON);
    expect(skip).toContain(`groq/${model} model requests/day cap reached (100/100`);
    const entry = limiter.getProviderReport().providers.find((p) => p.provider === "groq");
    expect(entry?.calls).toBe(100);
    expect(entry?.capHits).toBe(1);
    expect(entry?.dailyCapHits).toBe(1);
  });

  it("classifies Cloudflare daily free-allocation 429 as daily_cap_reached, not billing", async () => {
    const start = Date.UTC(2026, 11, 25, 12, 0, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);
    const body3036 = '[RATE_LIMIT_429] Cloudflare Workers AI rate limit: {"errors":[{"code":3036,"message":"you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare\'s Workers Paid plan if you would like to continue usage."}],"success":false}';
    const body4006 = '{"name":"AiError","internalCode":4006,"httpCode":429,"message":"AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare\'s Workers Paid plan if you would like to continue usage."}';

    expect(classifyProviderError("cloudflare", body3036)).toBe("daily_cap");
    expect(classifyProviderError("cloudflare", body4006)).toBe("daily_cap");
    expect(classifyAuthOrBillingFailure(body3036)).toBeNull();
    expect(classifyAuthOrBillingFailure(body4006)).toBeNull();

    await expect(
      limiter.run(
        { provider: "cloudflare", model: "@cf/openai/gpt-oss-120b", estTokens: 10 },
        async () => {
          throw new Error(body4006);
        },
      ),
    ).rejects.toThrow(/4006/);

    const skip = limiter.getSkipReason("cloudflare", "@cf/openai/gpt-oss-120b");
    expect(skip).toContain(DAILY_CAP_REASON);
    expect(skip).not.toContain(BILLING_FAILURE_REASON);
    const entry = limiter.getProviderReport().providers.find((p) => p.provider === "cloudflare");
    expect(entry?.dailyCapHits).toBe(1);
    expect(entry?.lastFailureReason).toBe(DAILY_CAP_REASON);
    expect(limiter.isAvailable("cloudflare", "@cf/openai/gpt-oss-120b")).toBe(false);
    clock.advance(nextProviderDailyReset("cloudflare", start) - clock.now() + 1);
    expect(limiter.isAvailable("cloudflare", "@cf/openai/gpt-oss-120b")).toBe(true);
  });

  it("classifies daily cap 429 as daily_cap_reached without opening the 5-minute breaker", async () => {
    const start = Date.UTC(2026, 11, 21, 18, 30, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    expect(classifyProviderError("openrouter", "[RATE_LIMIT_429] free-models-per-day")).toBe("daily_cap");
    expect(classifyProviderError("groq", "[RATE_LIMIT_429] rate limit exceeded")).toBe("rate_limit");

    await expect(
      limiter.run(
        { provider: "openrouter", model: "nvidia/nemotron-3.5-lightning:free", estTokens: 10 },
        async () => {
          throw new Error("[RATE_LIMIT_429] OpenRouter free-models-per-day daily cap reached");
        },
      ),
    ).rejects.toThrow(/free-models-per-day/);

    const skip = limiter.getSkipReason("openrouter", "nvidia/nemotron-3.5-lightning:free");
    expect(skip).toContain(DAILY_CAP_REASON);
    expect(skip).not.toContain("circuit open");
    const entry = limiter.getProviderReport().providers.find((p) => p.provider === "openrouter");
    expect(entry?.dailyCapHits).toBe(1);
    expect(entry?.cooldowns.some((c) => c.kind === DAILY_CAP_REASON && c.reason === DAILY_CAP_REASON)).toBe(true);

    const resetAt = nextProviderDailyReset("openrouter", start);
    clock.advance(BREAKER_OPEN_MS + 1);
    expect(limiter.isAvailable("openrouter")).toBe(false);
    expect(resetAt - start).toBeGreaterThan(BREAKER_OPEN_MS);
    clock.advance(resetAt - clock.now() + 1);
    expect(limiter.isAvailable("openrouter")).toBe(true);
  });

  it("uses the Gemini Pacific midnight reset boundary instead of shared UTC midnight", () => {
    const start = Date.UTC(2026, 11, 21, 6, 30, 0); // 2026-12-20 22:30 PST
    expect(getProviderDailyResetName("gemini")).toBe("gemini_pacific_midnight");
    expect(getProviderDailyResetName("openrouter")).toBe("openrouter_utc_midnight");
    expect(nextProviderDailyReset("gemini", start)).toBe(Date.UTC(2026, 11, 21, 8, 0, 0));
    expect(nextProviderDailyReset("openrouter", start)).toBe(Date.UTC(2026, 11, 22, 0, 0, 0));
    expect(nextProviderDailyReset("gemini", start)).not.toBe(
      nextProviderDailyReset("openrouter", start),
    );
  });

  it("classifies short 429 as rate_limited with a short cooldown, not until tomorrow", async () => {
    const start = Date.UTC(2026, 11, 21, 12, 0, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);
    const model = "openai/gpt-oss-20b";

    await expect(
      limiter.run(
        { provider: "groq", model, estTokens: 10 },
        async () => {
          throw new Error("[RATE_LIMIT_429] Groq rate limit exceeded");
        },
      ),
    ).rejects.toThrow(/429/);

    const skip = limiter.getSkipReason("groq", model);
    expect(skip).toContain(RATE_LIMIT_REASON);
    expect(skip).not.toContain(DAILY_CAP_REASON);
    const entry = limiter.getProviderReport().providers.find((p) => p.provider === "groq");
    expect(entry?.cooldowns.some((c) => c.kind === RATE_LIMIT_REASON && c.scope === "model")).toBe(true);

    clock.advance(RATE_LIMIT_COOLDOWN_MS + 1);
    expect(limiter.isAvailable("groq", model)).toBe(true);
  });

  it("sets auth_failure or billing_failure with the provider name and no timed 30-minute retry", async () => {
    const start = Date.UTC(2026, 11, 21, 12, 0, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    expect(classifyAuthOrBillingFailure("HTTP 401 Unauthorized invalid api key")).toBe(AUTH_FAILURE_REASON);
    expect(classifyAuthOrBillingFailure("HTTP 402 Payment Required")).toBe(BILLING_FAILURE_REASON);

    limiter.recordFailure("cohere", "command-a-03-2025", "HTTP 401 Unauthorized invalid api key");
    const authSkip = limiter.getSkipReason("cohere", "command-a-03-2025");
    expect(authSkip).toContain(AUTH_FAILURE_REASON);
    expect(authSkip).toContain("cohere");
    expect(authSkip).not.toContain("[BILLING_COOLDOWN_SKIP]");

    let billingCalls = 0;
    await expect(
      limiter.run(
        { provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b", estTokens: 10 },
        async () => {
          billingCalls += 1;
          throw new Error("HTTP 402 Payment Required: billing balance exhausted");
        },
      ),
    ).rejects.toThrow(/402/);
    expect(billingCalls).toBe(1);
    const billingSkip = limiter.getSkipReason("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(billingSkip).toContain(BILLING_FAILURE_REASON);
    expect(billingSkip).toContain("nvidia");

    const report = limiter.getProviderReport();
    const cohere = report.providers.find((p) => p.provider === "cohere");
    const nvidia = report.providers.find((p) => p.provider === "nvidia");
    expect(cohere?.lastFailureReason).toBe(AUTH_FAILURE_REASON);
    expect(cohere?.cooldowns.find((c) => c.kind === AUTH_FAILURE_REASON)).toMatchObject({
      runScoped: true,
      until: null,
      untilIso: null,
    });
    expect(nvidia?.lastFailureReason).toBe(BILLING_FAILURE_REASON);
    expect(nvidia?.cooldowns.some((c) => c.kind === BILLING_FAILURE_REASON && c.message.includes("nvidia"))).toBe(true);

    // Not a timed 30-minute retry: still cooled after 31 minutes and after a new day.
    clock.advance(31 * 60 * 1000);
    expect(limiter.isAvailable("cohere", "command-a-03-2025")).toBe(false);
    expect(limiter.isAvailable("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b")).toBe(false);
    await expect(
      limiter.run({ provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b", estTokens: 1 }, async () => {
        billingCalls += 1;
        return "never";
      }),
    ).rejects.toBeInstanceOf(LimiterSkipError);
    expect(billingCalls).toBe(1);
  });

  it("never selects retired GitHub or removed Mistral, reports only registered providers, and keeps Cohere status", () => {
    expect(ProviderRegistry.list()).not.toContain("github");
    expect(() => ProviderRegistry.get("github")).toThrow(/retired/i);
    expect(ProviderRegistry.list()).not.toContain("mistral");
    expect(getProviderRouteInfo("github")).toMatchObject({ status: "retired", selectable: false });
    expect(getProviderRouteInfo("mistral")).toMatchObject({ selectable: false });

    const limiter = new ProviderLimiter();
    limiter.recordFailure("mistral", "mistral-small-latest", "HTTP 402 Payment Required");
    const report = limiter.getProviderReport();
    const byProvider = new Map(report.providers.map((p) => [p.provider, p]));
    expect(byProvider.has("github")).toBe(false);
    expect(byProvider.has("mistral")).toBe(false);
    expect(byProvider.get("cohere")).toMatchObject({
      status: "unreliable",
      statusLabel: "unreliable_cohere_route",
    });
    expect(report.providers.map((p) => p.provider)).toEqual([
      "gemini",
      "groq",
      "openrouter",
      "cohere",
      "cloudflare",
      "nvidia",
    ]);
  });
});
