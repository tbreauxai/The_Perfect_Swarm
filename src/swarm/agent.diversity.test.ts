import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Agent } from "./agent.ts";
import { SwarmContext } from "./context.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import { GeminiAdapter } from "./providers/gemini.ts";
import { CohereAdapter } from "./providers/cohere.ts";
import { GroqAdapter } from "./providers/groq.ts";
import { globalProviderLimiter } from "./providers/limiter.ts";
import { buildCompactRunDiagnostics } from "./engine/runDiagnostics.ts";

const calls: string[] = [];

function registerMock(name: string, behavior: "ok" | "timeout") {
  ProviderRegistry.register({
    providerName: name,
    async call() {
      calls.push(name);
      if (behavior === "timeout") throw new Error("NVIDIA timed out");
      return JSON.stringify({ source: name });
    },
  } as any);
}

describe("analyst fallback diversity guard", () => {
  beforeEach(() => {
    calls.length = 0;
    globalProviderLimiter.reset();
    registerMock("div-gemini-mock", "ok");
    registerMock("div-dead-mock", "timeout");
    registerMock("div-nvidia-mock", "ok");
  });

  afterEach(() => {
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new CohereAdapter());
    ProviderRegistry.register(new GroqAdapter());
    globalProviderLimiter.reset();
  });

  it("prefers a fallback provider/model the other analyst is not using", async () => {
    const context = new SwarmContext();
    const a1 = new Agent("Quant Proposer", "gemini-x", "div-gemini-mock" as any, "k");
    a1.id = "a1";
    await a1.run("a1 prompt", context, { responseMimeType: "application/json", bypassCache: true });

    const a2 = new Agent(
      "Market Proposer",
      "gemini-x",
      "div-dead-mock" as any,
      "k",
      undefined,
      [
        { provider: "div-gemini-mock" as any, modelName: "gemini-x", apiKey: "k" },
        { provider: "div-nvidia-mock" as any, modelName: "nemotron-y", apiKey: "k" },
      ]
    );
    a2.id = "a2";
    a2.preserveFallbackOrder = true;
    const result: any = await a2.run("a2 prompt", context, { responseMimeType: "application/json", bypassCache: true });

    expect(result.source).toBe("div-nvidia-mock");
    expect(calls.filter((name) => name === "div-gemini-mock")).toHaveLength(1);
    expect(calls).toContain("div-dead-mock");
    expect(calls).toContain("div-nvidia-mock");
    expect(context.events.some((ev) => ev.action === "diversity_degraded")).toBe(false);
  });

  it("uses declared peer primary targets before the other analyst has started", async () => {
    const context = new SwarmContext();
    const a2 = new Agent(
      "Market Proposer",
      "gemini-x",
      "div-dead-mock" as any,
      "k",
      undefined,
      [
        { provider: "div-gemini-mock" as any, modelName: "gemini-x", apiKey: "k" },
        { provider: "div-nvidia-mock" as any, modelName: "nemotron-y", apiKey: "k" },
      ]
    );
    a2.id = "a2";
    a2.preserveFallbackOrder = true;
    a2.peerPrimaryTargets = [{ seat: "a1", provider: "div-gemini-mock", model: "gemini-x" }];
    const result: any = await a2.run("a2 prompt", context, { responseMimeType: "application/json", bypassCache: true });

    expect(result.source).toBe("div-nvidia-mock");
    expect(calls).not.toContain("div-gemini-mock");
  });

  it("keeps a colliding fallback answer and records diversity_degraded in the log and diagnostics", async () => {
    const context = new SwarmContext();
    const a1 = new Agent("Quant Proposer", "gemini-x", "div-gemini-mock" as any, "k");
    a1.id = "a1";
    await a1.run("a1 prompt", context, { responseMimeType: "application/json", bypassCache: true });

    const a2 = new Agent(
      "Market Proposer",
      "gemini-x",
      "div-dead-mock" as any,
      "k",
      undefined,
      [{ provider: "div-gemini-mock" as any, modelName: "gemini-x", apiKey: "k" }]
    );
    a2.id = "a2";
    a2.preserveFallbackOrder = true;
    const result: any = await a2.run("a2 prompt", context, { responseMimeType: "application/json", bypassCache: true });

    expect(result.source).toBe("div-gemini-mock");
    const noteEvent = context.events.find((ev) => ev.action === "diversity_degraded");
    expect(noteEvent).toBeTruthy();
    expect((noteEvent as any).output?.note).toBe("diversity_degraded");
    expect((noteEvent as any).output?.seat).toBe("a2");
    expect((noteEvent as any).output?.peerSeats).toContain("a1");
    expect(String((noteEvent as any).prompt)).toContain("diversity_degraded");

    const diagnostics = buildCompactRunDiagnostics({ events: context.events, totalMs: 10 });
    expect(diagnostics.diversityDegraded).toBe(true);
    expect(diagnostics.diversityDegradedNotes?.length).toBe(1);
    expect(diagnostics.diversityDegradedNotes?.[0]).toContain("diversity_degraded");
  });
});
