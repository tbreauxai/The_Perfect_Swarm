import type { AgentConfig, Provider, SwarmEngineSettings } from "../types.ts";
import { resolveProvider } from "./utils.ts";
import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from "../providers/registry.ts";

/**
 * Morning runs (responseSchema 'morning_judge') route to Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Gemini first,
 * keeping Groq as last-resort fallback only so interactive chat/analyze runs keep Groq budget clean.
 */
export const MORNING_POOL_PROVIDERS: Provider[] = [
  "cloudflare",
  "nvidia",
  "openrouter",
  "cohere",
  "gemini",
  "groq",
];
export const MORNING_GROQ_JUDGE_MODEL = "openai/gpt-oss-120b";
/** Live NVIDIA NIM model from the current provider catalog; `meta/llama-3.3-70b-instruct` returns HTTP 410 Gone. */
export const MORNING_NVIDIA_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

export function getMorningPoolProviders(): Provider[] {
  return MORNING_POOL_PROVIDERS;
}

/** Non-Groq-first routing for morning specialist seats. */
export const MORNING_NO_GROQ_SEAT_REPLACEMENTS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: "cloudflare" as Provider, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  { provider: "nvidia" as Provider, model: MORNING_NVIDIA_MODEL },
  { provider: "openrouter" as Provider, model: "nvidia/nemotron-3.5-lightning:free" },
  { provider: "cohere" as Provider, model: "command-a-03-2025" },
  { provider: "gemini" as Provider, model: "gemini-3.1-flash-lite" },
  { provider: "groq" as Provider, model: "openai/gpt-oss-20b" },
];

/** Non-Groq-first routing for morning judge seat. */
export const MORNING_NO_GROQ_JUDGE_REPLACEMENTS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: "cloudflare" as Provider, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  { provider: "nvidia" as Provider, model: MORNING_NVIDIA_MODEL },
  { provider: "openrouter" as Provider, model: "nvidia/nemotron-3.5-lightning:free" },
  { provider: "cohere" as Provider, model: "command-a-03-2025" },
  { provider: "gemini" as Provider, model: "gemini-3.1-flash-lite" },
  { provider: "groq" as Provider, model: MORNING_GROQ_JUDGE_MODEL },
];

function isManagerSeat(a: AgentConfig): boolean {
  return a.id === "manager" || a.role === "Manager Node";
}

const HOSTED_PROVIDERS = new Set<string>([
  "groq",
  "gemini",
  "cohere",
  "openrouter",
  "nvidia",
  "cloudflare",
]);

type MorningReplacement = { provider: Provider; model: string };

function normalizeSeatModelKey(provider?: string, model?: string): string {
  const p = String(provider || "").trim().toLowerCase();
  let m = String(model || "").trim().toLowerCase();
  if (p && m.startsWith(`${p}/`)) m = m.slice(p.length + 1);
  return `${p}::${m}`;
}

function seatLabel(a: AgentConfig, index: number): string {
  return a.id || a.role || `seat-${index + 1}`;
}

function replacementKey(pick: MorningReplacement): string {
  return normalizeSeatModelKey(String(pick.provider), pick.model);
}

function withReplacement(a: AgentConfig, pick: MorningReplacement): AgentConfig {
  return {
    ...a,
    provider: pick.provider,
    model: pick.model,
    apiKey: undefined,
  };
}

/**
 * Builds the morning seat plan with one distinct provider/model per seat.
 *
 * Seats that keep their configured non-Groq/non-OpenRouter provider (including
 * the manager when it already has Cohere/Gemini) reserve their model
 * first. Remaining judge and Groq/OpenRouter seats then walk the existing
 * Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Gemini -> Groq
 * preference order and skip provider/models already assigned. When fewer
 * distinct options exist than seats, the plan warns and assigns the preferred
 * available option instead of duplicating silently or dropping a role.
 */
export function buildMorningSeatPlan(
  agents: AgentConfig[],
  settings: SwarmEngineSettings | undefined,
): AgentConfig[] {
  const settingsForKeys = (settings || {}) as SwarmEngineSettings;
  const keyPresence = new Map<string, boolean>();
  const hasKey = (provider: string): boolean => {
    if (!keyPresence.has(provider)) {
      keyPresence.set(provider, !!resolveProvider(provider, settingsForKeys).key);
    }
    return keyPresence.get(provider) === true;
  };

  const seatCandidates = MORNING_NO_GROQ_SEAT_REPLACEMENTS.filter((r) => hasKey(r.provider));
  const judgeCandidates = MORNING_NO_GROQ_JUDGE_REPLACEMENTS.filter((r) => hasKey(r.provider));

  const plan: Array<AgentConfig | null> = new Array(agents.length).fill(null);
  const usedByKey = new Map<string, string>();

  // First pass: reserve seats that keep their own provider/model, rotating a
  // duplicate kept seat to the next different available option.
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const removed = isRemovedProvider(a.provider);
    if (!HOSTED_PROVIDERS.has(a.provider) && !removed) {
      plan[i] = a;
      continue;
    }
    if (removed) continue;
    if (a.provider === "groq" || a.provider === "openrouter") continue;

    const label = seatLabel(a, i);
    const ownKey = normalizeSeatModelKey(a.provider, a.model);
    if (!usedByKey.has(ownKey)) {
      usedByKey.set(ownKey, label);
      plan[i] = a;
      continue;
    }
    const candidates = isManagerSeat(a) ? judgeCandidates : seatCandidates;
    const pick = candidates.find((r) => !usedByKey.has(replacementKey(r)));
    if (pick) {
      usedByKey.set(replacementKey(pick), label);
      plan[i] = withReplacement(a, pick);
      continue;
    }
    console.warn(
      `[Morning] Seat ${label} duplicates ${a.provider}/${a.model} (already used by ${usedByKey.get(ownKey)}); no different provider/model is available, assigning as designed.`,
    );
    plan[i] = a;
  }

  // Second pass: judge and Groq/OpenRouter seats pick the first available
  // provider/model that no other seat uses.
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const wasRemoved = isRemovedProvider(a.provider);
    if (!HOSTED_PROVIDERS.has(a.provider) && !wasRemoved) continue;
    if (plan[i] !== null) continue;
    const manager = isManagerSeat(a);
    if (!manager && a.provider !== "groq" && a.provider !== "openrouter" && !wasRemoved) continue;

    const label = seatLabel(a, i);
    const candidates = manager ? judgeCandidates : seatCandidates;
    if (candidates.length === 0) {
      if (manager && !wasRemoved) {
        const ownKey = normalizeSeatModelKey(a.provider, a.model);
        const existing = usedByKey.get(ownKey);
        if (existing && existing !== label) {
          console.warn(
            `[Morning] Seat ${label} duplicates ${a.provider}/${a.model} (already used by ${existing}); no different provider/model is available, assigning as designed.`,
          );
        }
        if (!existing) usedByKey.set(ownKey, label);
        plan[i] = a;
      } else if (wasRemoved) {
        console.warn(
          `[Morning] Dropping seat ${label}: provider ${a.provider} was removed and no remaining provider key is set (${NO_REMAINING_PROVIDER_OUTCOME}).`,
        );
        plan[i] = null;
      } else {
        console.warn(
          `[Morning] Dropping seat ${label}: no non-Groq or fallback key is set.`,
        );
        plan[i] = null;
      }
      continue;
    }

    const unique = candidates.find((r) => !usedByKey.has(replacementKey(r)));
    if (unique) {
      usedByKey.set(replacementKey(unique), label);
      plan[i] = withReplacement(a, unique);
      continue;
    }

    const fallback = candidates[0]!;
    console.warn(
      `[Morning] Fewer distinct provider/model options than seats: ${candidates.length} option(s) available, seat ${label} duplicates ${fallback.provider}/${fallback.model} (already used by ${usedByKey.get(replacementKey(fallback))}).`,
    );
    plan[i] = withReplacement(a, fallback);
  }

  return plan.filter((a): a is AgentConfig => a !== null);
}

export function applyMorningProviderPolicy(
  agents: AgentConfig[],
  settings: SwarmEngineSettings | undefined,
): AgentConfig[] {
  return buildMorningSeatPlan(agents, settings);
}
