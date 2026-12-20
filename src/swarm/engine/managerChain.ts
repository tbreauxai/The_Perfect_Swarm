import type { GoogleGenAI } from "@google/genai";
import type {
  ProviderCredential,
  Provider,
  AgentConfig,
  SwarmEngineSettings,
} from "../types.ts";
import { resolveProvider } from "./utils.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";
import { getModelCapabilities } from "../modelCapabilities.ts";
import { DEFAULT_PROVIDER_MODELS } from "../agent.ts";

/**
 * Ordered server-side manager/critic fallback chain (S2 non-Google-first order).
 * Free providers first; Cohere and Mistral are the last-resort free providers so one
 * bad page/provider cooldown cannot end the whole manager pass. NEVER includes gemini-4-hydrogen.
 */
export const MANAGER_CHAIN: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: "cloudflare" as Provider, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  { provider: "groq" as Provider, model: "openai/gpt-oss-120b" },
  { provider: "groq" as Provider, model: "openai/gpt-oss-20b" },
  { provider: "nvidia" as Provider, model: "nvidia/nemotron-3.5-lightning-30b-a3b" },
  { provider: "gemini" as Provider, model: "gemini-3.5-flash-lite" },
  { provider: "cohere" as Provider, model: "command-a-03-2025" },
  { provider: "mistral" as Provider, model: "mistral-small-latest" },
  { provider: "groq" as Provider, model: "qwen/qwen3.8-27b" },
];

/**
 * Spreads fallback candidates so single-slot / contended providers (e.g. groq concurrency=1 / 8k TPM)
 * are not stacked consecutively or placed ahead of uncontended providers when alternatives exist.
 */
function spreadContendedFallbacks(list: ProviderCredential[]): ProviderCredential[] {
  if (list.length <= 1) return list;
  const remaining = [...list];
  const out: ProviderCredential[] = [];
  const isSingleSlotProvider = (cred: ProviderCredential): boolean => {
    const cfg = getModelCapabilities(cred.provider, cred.modelName);
    return cfg.managed && cfg.concurrency <= 1 && cfg.tokensPerMinute !== undefined;
  };
  let prevProvider: string | null = null;
  let prevCred: ProviderCredential | null = null;
  while (remaining.length > 0) {
    const prevWasSingleSlot = prevCred !== null && isSingleSlotProvider(prevCred);
    // 1. Prefer uncontended candidate that avoids repeating a single-slot provider
    let idx = remaining.findIndex(
      (c) =>
        (!prevWasSingleSlot || c.provider !== prevProvider) &&
        !globalProviderLimiter.isContended(c.provider, c.modelName),
    );
    // 2. Else prefer any candidate that avoids repeating a single-slot provider
    if (idx === -1 && prevWasSingleSlot) {
      idx = remaining.findIndex((c) => c.provider !== prevProvider);
    }
    // 3. Else prefer any uncontended candidate
    if (idx === -1) {
      idx = remaining.findIndex(
        (c) => !globalProviderLimiter.isContended(c.provider, c.modelName),
      );
    }
    // 4. Fallback to first remaining
    if (idx === -1) idx = 0;
    const [picked] = remaining.splice(idx, 1);
    if (picked === undefined) break;
    out.push(picked);
    prevProvider = picked.provider;
    prevCred = picked;
  }
  return out;
}

/**
 * MANAGER_CHAIN entries that have a server (Render env) key and a closed circuit/live model.
 * `exclude` drops the manager's own provider+model (an empty model drops every entry for that provider).
 */
export function buildManagerChain(
  defaultAi?: GoogleGenAI,
  exclude?: { provider: string; model?: string },
): ProviderCredential[] {
  const out: ProviderCredential[] = [];
  for (const entry of MANAGER_CHAIN) {
    if (
      exclude &&
      entry.provider === exclude.provider &&
      (!exclude.model || exclude.model === entry.model)
    )
      continue;
    if (!globalProviderLimiter.isAvailable(entry.provider, entry.model))
      continue;
    // Server env keys only (empty settings): the chain never depends on a user-supplied key.
    const { key, client } = resolveProvider(
      entry.provider,
      {} as SwarmEngineSettings,
      defaultAi,
    );
    if (!key) continue;
    out.push({
      provider: entry.provider,
      modelName: entry.model,
      apiKey: key,
      aiClient: client,
    });
  }
  return spreadContendedFallbacks(out);
}

/**
 * L43: server-keyed free safety fallbacks for chat analyst seats. These fill the
 * gap left when only Gemini/Groq hold seats (Groq can be TPM-blocked after two
 * Gemini failures). Assigned seat models are never changed; a provider that has
 * its own seat keeps that seat's model.
 */
export const DEFAULT_ANALYST_SAFETY_FALLBACKS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: "nvidia" as Provider, model: "nvidia/nemotron-3.5-super-vl-120b-a12b" },
  { provider: "cloudflare" as Provider, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
];

function isMockOrPlaceholderProvider(provider?: string): boolean {
  const p = String(provider || "").toLowerCase().trim();
  if (!p || p === "none") return true;
  return p === "simulated" || p === "mock" || p === "custom-mock" || p.includes("mock") || p.includes("simulated");
}

/**
 * Global analyst fallback pool: every provider with a key (user or env), using that provider's seat model
 * when one is configured, else DEFAULT_PROVIDER_MODELS. Open circuits / dead models are left out.
 * L43: chat runs also include server-keyed NVIDIA Super + Cloudflare safety fallbacks
 * even when neither holds a seat, so a Gemini failure plus Groq TPM exhaustion cannot
 * degrade an analyst. seatModelsOnly (morning runs): only providers that already have a seat
 * model in this run, i.e. the pre-PS3 behavior. Morning never borrows from the global pool, so the cron can't burn chat quota.
 */
export function buildAnalystPool(
  providers: Provider[],
  settings: SwarmEngineSettings | undefined,
  rawAgents: AgentConfig[],
  defaultAi?: GoogleGenAI,
  options: { seatModelsOnly?: boolean; includeSafetyFallbacks?: boolean } = {},
): ProviderCredential[] {
  const pool: ProviderCredential[] = [];
  const includeSafetyFallbacks = options.includeSafetyFallbacks !== false;
  const hasRealSeat = rawAgents.some(
    (a: AgentConfig) => !!a && a.provider !== "none" && !isMockOrPlaceholderProvider(a.provider),
  );
  for (const p of providers) {
    const { key, client } = resolveProvider(
      p,
      settings,
      defaultAi,
    );
    if (!key) continue;
    const seat = rawAgents.find(
      (a: AgentConfig) =>
        a.provider === p && a.model && a.model.trim().length > 0,
    );
    let model = "";
    if (seat) {
      model = (seat.model || DEFAULT_PROVIDER_MODELS[p] || "").trim();
    } else if (!options.seatModelsOnly && includeSafetyFallbacks && hasRealSeat) {
      const safety = DEFAULT_ANALYST_SAFETY_FALLBACKS.find((s) => s.provider === p);
      if (!safety) continue;
      model = safety.model;
    } else {
      // Only fall back to a provider the user actually put on a seat.
      // An env key alone is not a selection, except server-keyed chat safety fallbacks above.
      continue;
    }
    if (!model) continue;
    if (!globalProviderLimiter.isAvailable(p, model)) continue;
    if (settings?.disableFallback && p === 'cloudflare') continue;
    pool.push({ provider: p, apiKey: key, modelName: model, aiClient: client });
  }
  return pool;
}

/** Concatenate fallback lists, keeping the first available occurrence of each provider+model and spreading contended slots. */
export function mergeFallbacks(
  ...lists: ProviderCredential[][]
): ProviderCredential[] {
  const seen = new Set<string>();
  const out: ProviderCredential[] = [];
  for (const list of lists) {
    for (const f of list) {
      if (!globalProviderLimiter.isAvailable(f.provider, f.modelName)) continue;
      const k = `${f.provider}::${f.modelName || ""}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(f);
    }
  }
  return spreadContendedFallbacks(out);
}
