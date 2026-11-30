import type { AgentConfig, Provider, SwarmEngineSettings } from "../types.ts";
import { resolveProvider } from "./utils.ts";

/**
 * Morning runs (responseSchema 'morning_judge') route to Cloudflare -> NVIDIA -> OpenRouter -> Mistral -> Gemini first,
 * keeping Groq as last-resort fallback only so interactive chat/analyze runs keep Groq budget clean.
 */
export const MORNING_POOL_PROVIDERS: Provider[] = [
  "cloudflare",
  "nvidia",
  "openrouter",
  "mistral",
  "gemini",
  "groq",
];
export const MORNING_GROQ_JUDGE_MODEL = "openai/gpt-oss-120b";

export function getMorningPoolProviders(): Provider[] {
  return MORNING_POOL_PROVIDERS;
}

/** Non-Groq-first routing for morning specialist seats. */
export const MORNING_NO_GROQ_SEAT_REPLACEMENTS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: "cloudflare" as Provider, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  { provider: "nvidia" as Provider, model: "meta/llama-3.3-70b-instruct" },
  { provider: "openrouter" as Provider, model: "meta-llama/llama-3.3-70b-instruct:free" },
  { provider: "mistral" as Provider, model: "mistral-small-latest" },
  { provider: "gemini" as Provider, model: "gemini-3.1-flash-lite" },
  { provider: "groq" as Provider, model: "openai/gpt-oss-20b" },
];

/** Non-Groq-first routing for morning judge seat. */
export const MORNING_NO_GROQ_JUDGE_REPLACEMENTS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: "cloudflare" as Provider, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  { provider: "nvidia" as Provider, model: "meta/llama-3.3-70b-instruct" },
  { provider: "openrouter" as Provider, model: "meta-llama/llama-3.3-70b-instruct:free" },
  { provider: "mistral" as Provider, model: "mistral-small-latest" },
  { provider: "gemini" as Provider, model: "gemini-3.1-flash-lite" },
  { provider: "groq" as Provider, model: MORNING_GROQ_JUDGE_MODEL },
];

function isManagerSeat(a: AgentConfig): boolean {
  return a.id === "manager" || a.role === "Manager Node";
}

const HOSTED_PROVIDERS = new Set<string>([
  "groq",
  "gemini",
  "mistral",
  "openrouter",
  "nvidia",
  "cloudflare",
]);

export function applyMorningProviderPolicy(
  agents: AgentConfig[],
  settings: SwarmEngineSettings | undefined,
): AgentConfig[] {
  const hasKey = (p: string) =>
    !!resolveProvider(p, (settings || {}) as SwarmEngineSettings).key;

  const out: AgentConfig[] = [];
  for (const a of agents) {
    if (!HOSTED_PROVIDERS.has(a.provider)) {
      out.push(a);
      continue;
    }
    if (isManagerSeat(a)) {
      const judgePick = MORNING_NO_GROQ_JUDGE_REPLACEMENTS.find((r) => hasKey(r.provider));
      if (judgePick) {
        out.push({
          ...a,
          provider: judgePick.provider,
          model: judgePick.model,
          apiKey: undefined,
        });
      } else {
        out.push(a);
      }
      continue;
    }
    if (a.provider !== "groq" && a.provider !== "openrouter") {
      out.push(a);
      continue;
    }
    const seatPick = MORNING_NO_GROQ_SEAT_REPLACEMENTS.find((r) => hasKey(r.provider));
    if (!seatPick) {
      console.warn(
        `[Morning] Dropping seat ${a.id || a.role}: no non-Groq or fallback key is set.`,
      );
      continue;
    }
    out.push({
      ...a,
      provider: seatPick.provider,
      model: seatPick.model,
      apiKey: undefined,
    });
  }
  return out;
}
