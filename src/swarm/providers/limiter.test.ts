import { describe, it, expect } from "vitest";
import {
  ProviderLimiter,
  LimiterSkipError,
  nextUtcMidnight,
  BREAKER_OPEN_MS,
  DEAD_MODEL_MS,
  RETRY_503_BACKOFF_MS,
} from "./limiter.ts";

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

describe("ProviderLimiter (PS2)", () => {
  it("groq: defers a call that fits within ~10s and skips one that would wait longer", async () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 15, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);
    const ok = async () => "ok";

    await limiter.run(
      { provider: "groq", model: "openai/gpt-oss-120b", estTokens: 5000 },
      ok,
    );

    // 5000 + 3000 > 7000 and the window frees in ~60s: skip, don't wait.
    await expect(
      limiter.run(
        { provider: "groq", model: "openai/gpt-oss-120b", estTokens: 3000 },
        ok,
      ),
    ).rejects.toBeInstanceOf(LimiterSkipError);

    // 55s later the first entry frees in ~5s, so the call waits (deferred) and then runs.
    clock.advance(55_000);
    const out = await limiter.run(
      { provider: "groq", model: "openai/gpt-oss-120b", estTokens: 3000 },
      ok,
    );
    expect(out).toBe("ok");
    expect(clock.sleeps.some((ms) => ms > 0 && ms <= 10_000)).toBe(true);
  });

  it("groq: runs one call at a time (concurrency 1)", async () => {
    const limiter = new ProviderLimiter();
    let active = 0;
    let maxActive = 0;
    const job = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return "done";
    };
    await Promise.all([
      limiter.run({ provider: "groq", model: "m", estTokens: 10 }, job),
      limiter.run({ provider: "groq", model: "m", estTokens: 10 }, job),
    ]);
    expect(maxActive).toBe(1);
  });

  it("openrouter: free-models-per-day 429 opens the circuit until 00:00 UTC", async () => {
    const start = Date.UTC(2026, 9, 16, 18, 30, 0);
    const clock = makeClock(start);
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    await expect(
      limiter.run(
        { provider: "openrouter", model: "x:free", estTokens: 10 },
        async () => {
          throw new Error(
            "[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: Rate limit exceeded: free-models-per-day",
          );
        },
      ),
    ).rejects.toThrow(/free-models-per-day/);

    expect(limiter.isAvailable("openrouter")).toBe(false);
    expect(limiter.getSkipReason("openrouter", "x:free")).toContain("daily_cap_reached");
    await expect(
      limiter.run(
        { provider: "openrouter", model: "other:free", estTokens: 10 },
        async () => "never",
      ),
    ).rejects.toBeInstanceOf(LimiterSkipError);

    const midnight = nextUtcMidnight(start);
    expect(midnight).toBe(Date.UTC(2026, 9, 17, 0, 0, 0));
    clock.advance(midnight - start - 1);
    expect(limiter.isAvailable("openrouter")).toBe(false);
    clock.advance(2);
    expect(limiter.isAvailable("openrouter")).toBe(true);
  });

  it("404 model-not-found marks only that model dead for 24h", async () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 12, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    await expect(
      limiter.run(
        { provider: "gemini", model: "gone-model", estTokens: 10 },
        async () => {
          throw new Error("Gemini API Error (404): NOT_FOUND model not found");
        },
      ),
    ).rejects.toThrow(/404/);

    expect(limiter.isAvailable("gemini", "gone-model")).toBe(false);
    expect(limiter.isAvailable("gemini", "live-model")).toBe(true);
    expect(limiter.isAvailable("gemini")).toBe(true);

    clock.advance(DEAD_MODEL_MS + 1);
    expect(limiter.isAvailable("gemini", "gone-model")).toBe(true);
  });

  it("3 consecutive 429/5xx open the provider for 5 minutes; a success resets the count", async () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 12, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);
    const fail429 = async () => {
      throw new Error("[RATE_LIMIT_429] NVIDIA API rate limit exceeded");
    };

    // Short 429s cool each model for 60s; distinct models still trip the provider breaker.
    await expect(
      limiter.run({ provider: "nvidia", model: "m1", estTokens: 1 }, fail429),
    ).rejects.toThrow();
    await expect(
      limiter.run({ provider: "nvidia", model: "m2", estTokens: 1 }, fail429),
    ).rejects.toThrow();
    await limiter.run(
      { provider: "nvidia", model: "m3", estTokens: 1 },
      async () => "ok",
    ); // resets the count
    await expect(
      limiter.run({ provider: "nvidia", model: "m4", estTokens: 1 }, fail429),
    ).rejects.toThrow();
    await expect(
      limiter.run({ provider: "nvidia", model: "m5", estTokens: 1 }, fail429),
    ).rejects.toThrow();
    expect(limiter.isAvailable("nvidia")).toBe(true);
    await expect(
      limiter.run({ provider: "nvidia", model: "m6", estTokens: 1 }, fail429),
    ).rejects.toThrow();
    expect(limiter.isAvailable("nvidia")).toBe(false);

    clock.advance(BREAKER_OPEN_MS + 1);
    expect(limiter.isAvailable("nvidia")).toBe(true);
  });

  it("executes transient 503 once and never retries in the limiter (retry moved to executor)", async () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 12, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    let calls503 = 0;
    await expect(
      limiter.run(
        { provider: "gemini", model: "g", estTokens: 1 },
        async () => {
          calls503++;
          throw new Error("[SERVER_ERROR_503] service unavailable");
        },
      ),
    ).rejects.toThrow(/503/);
    expect(calls503).toBe(1);
    expect(clock.sleeps.some((ms) => ms >= 1200 && ms <= 2000)).toBe(false);

    let nvidiaCalls = 0;
    await expect(
      limiter.run(
        { provider: "nvidia", model: "m", estTokens: 1 },
        async () => {
          nvidiaCalls++;
          throw new Error("[SERVER_ERROR_503] service unavailable");
        },
      ),
    ).rejects.toThrow(/503/);
    expect(nvidiaCalls).toBe(1);
    expect(clock.sleeps).not.toContain(RETRY_503_BACKOFF_MS);

    const limiter429 = new ProviderLimiter(undefined, clock.now, clock.sleep);
    let calls429 = 0;
    await expect(
      limiter429.run(
        { provider: "gemini", model: "g429", estTokens: 1 },
        async () => {
          calls429++;
          throw new Error("[RATE_LIMIT_429] quota");
        },
      ),
    ).rejects.toThrow();
    expect(calls429).toBe(1);
  });

  it("passes unmanaged providers (mocks/simulated) straight through", async () => {
    const limiter = new ProviderLimiter();
    for (let i = 0; i < 5; i++) {
      await expect(
        limiter.run(
          { provider: "custom-mock", model: "m", estTokens: 1 },
          async () => {
            throw new Error("[RATE_LIMIT_429] x");
          },
        ),
      ).rejects.toThrow();
    }
    expect(limiter.isAvailable("custom-mock")).toBe(true);
  });

  it("marks auth/billing and model cooldowns unavailable immediately and reports contention on saturated slots", async () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 12, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    limiter.recordFailure("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "HTTP 403 Forbidden");
    expect(limiter.isAvailable("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toBe(false);
    expect(limiter.isContended("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toBe(true);
    expect(limiter.getSkipReason("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toContain("auth_failure");
    expect(limiter.getSkipReason("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toContain("cloudflare");

    await expect(
      limiter.run(
        { provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", estTokens: 10 },
        async () => "never",
      ),
    ).rejects.toBeInstanceOf(LimiterSkipError);

    limiter.openModelCooldown("groq", "qwen/qwen3.8-27b", 60_000, "[COOLDOWN_SKIP] timeout");
    expect(limiter.isAvailable("groq", "qwen/qwen3.8-27b")).toBe(false);
    expect(limiter.isContended("groq", "qwen/qwen3.8-27b")).toBe(true);
    expect(limiter.isAvailable("groq", "openai/gpt-oss-20b")).toBe(true);
    expect(limiter.isContended("groq", "openai/gpt-oss-20b")).toBe(false);
  });

  it("L50: bad output never opens cooldowns, dead-model marks, or the provider breaker", async () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 12, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);
    const parseErr: any = new Error(
      '[PARSE_FAILED:max_tokens] nvidia/model output truncated: 404 NOT_FOUND billing quota exceeded 429 503',
    );
    parseErr.parseFailed = true;
    parseErr.reason = 'max_tokens';

    for (let i = 0; i < 4; i++) {
      await expect(
        limiter.run(
          { provider: "gemini", model: "gemini-3.5-flash-lite", estTokens: 10 },
          async () => {
            throw parseErr;
          },
        ),
      ).rejects.toThrow(/PARSE_FAILED/);
      expect(limiter.getSkipReason("gemini", "gemini-3.5-flash-lite")).toBeNull();
    }

    limiter.recordFailure("groq", "openai/gpt-oss-120b", '[PARSE_FAILED:unparsed_json] {"billing":"401 quota 429"}');
    expect(limiter.getSkipReason("groq", "openai/gpt-oss-120b")).toBeNull();
    limiter.recordFailure("nvidia", "nemotron-3-ultra-550b-a55b", '[EMPTY_COMPLETION] 404 429 finish_reason=length', true, 12000);
    expect(limiter.getSkipReason("nvidia", "nemotron-3-ultra-550b-a55b")).toBeNull();
    limiter.recordFailure("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", 'SCHEMA_VALIDATION_FAILED: raw snippet mentions 503');
    expect(limiter.getSkipReason("cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toBeNull();
  });

  it("timeouts never open a model cooldown; rate-limit and overload cooldowns stay intact", () => {
    const clock = makeClock(Date.UTC(2026, 9, 16, 12, 0, 0));
    const limiter = new ProviderLimiter(undefined, clock.now, clock.sleep);

    for (const msg of [
      "[TIMEOUT] Request timed out after 55000ms",
      "AbortError timed out",
      "network timeout",
    ]) {
      limiter.recordFailure("nvidia", "nemotron-3-ultra-550b-a55b", msg, true, 12000);
      expect(limiter.getSkipReason("nvidia", "nemotron-3-ultra-550b-a55b")).toBeNull();
    }

    limiter.recordFailure("gemini", "gemini-3.5-flash-lite", "429 rate limit exceeded", true, 1000);
    expect(limiter.getSkipReason("gemini", "gemini-3.5-flash-lite")).toContain("rate_limited");
    expect(limiter.getSkipReason("gemini", "gemini-3.5-flash-lite")).toContain("route cooled for run");
    expect(limiter.getSkipReason("gemini", "gemini-3.8-flash")).toContain("route cooled for run");

    limiter.recordFailure("groq", "openai/gpt-oss-120b", "503 overloaded", true, 1000);
    limiter.recordFailure("groq", "openai/gpt-oss-120b", "503 overloaded", true, 1000);
    limiter.recordFailure("groq", "openai/gpt-oss-120b", "503 overloaded", true, 1000);
    expect(limiter.getSkipReason("groq", "openai/gpt-oss-120b")).toContain("circuit open");
  });
});
