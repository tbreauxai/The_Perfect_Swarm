import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeSwarmWorkflow } from "./index.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from "../loadBalancer.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";

const DATA = [
  "event_id=nba-401910121 | sport=basketball_nba | Cleveland Cavaliers @ Orlando Magic | rows=R8:SPR ORL -3.5(-110),R9:SPR CLE +3.5(-110),R10:ML ORL(-150),R11:ML CLE(+130),R12:TOT O 210.5(-110),R13:TOT U 210.5(-110)",
  "event_id=nba-401910120 | sport=basketball_nba | Golden State Warriors @ Indiana Pacers | rows=R20:SPR IND -4.5(-110),R21:SPR GSW +4.5(-110),R22:ML IND(-180),R23:ML GSW(+155),R24:TOT O 225.5(-110),R25:TOT U 225.5(-110)",
].join("\n");

const GUARDRAIL_RULE = "Never back a taxed parlay leg.";
const PLAYBOOK_TEXT = "Cap parlay legs at two unless caller allows more.";
const GUARDRAIL_ROW = {
  id: "11111111-1111-4111-8111-111111111111",
  app_id: "l94-read-app",
  domain: "sports_analytics",
  rule: GUARDRAIL_RULE,
  trigger_condition: "parlay legs > 1 and odds taxed",
  verification_check: "leg count and price check",
  severity: "high",
  confidence: 0.8,
  occurrences: 3,
  source_feedback_ids: ["fb-1"],
  status: "live",
  created_at: "2026-12-16T00:00:00.000Z",
  updated_at: "2026-12-16T00:00:00.000Z",
};
const SKILL_PACK_ROW = {
  skill_id: "parlay-guard",
  version: "1.0.0",
  app_scope: ["l94-read-app"],
  domains: ["sports_analytics"],
  triggers: [{ type: "intent", value: "parlay" }],
  allowed_tools: ["get_game_board"],
  delegation_roles: ["analyst"],
  verification_rules: [{ check: "leg_count", max: 2 }],
  playbook_markdown: `# Playbook\n${PLAYBOOK_TEXT}`,
  checksum: "sha256:abc",
  status: "live",
  created_at: "2026-12-16T00:00:00.000Z",
  updated_at: "2026-12-16T00:00:00.000Z",
};

const A1 = {
  id: "a1",
  role: "Quant Proposer",
  provider: "l94-a1-mock",
  apiKey: "k",
  model: "m",
};
const A2 = {
  id: "a2",
  role: "Market Proposer",
  provider: "l94-a2-mock",
  apiKey: "k",
  model: "m",
};
const CRITIC = {
  id: "critic",
  role: "Risk Critic",
  provider: "l94-critic-mock",
  apiKey: "k",
  model: "m",
};
const MANAGER = {
  id: "manager",
  role: "Manager Node",
  provider: "l94-manager-mock",
  apiKey: "k",
  model: "m",
};

const PROPOSE_CARD = {
  seat: "a1",
  picks: [
    { row: "R11", note: "value" },
    { row: "R24", note: "value" },
  ],
  parlay: { rows: ["R11", "R24"], targetFit: "in" as const },
  edge: 2.5,
  key_risk: "late injury report",
  confidence: 0.6,
  status: "ok" as const,
};

const PASS_CARD = {
  seat: "a2",
  picks: [],
  parlay: { rows: [], targetFit: "none" as const },
  edge: 0,
  key_risk: "No qualified edge.",
  confidence: 0.4,
  status: "no_play" as const,
};

const CRITIC_APPROVE = {
  seat: "critic",
  picks: [
    { row: "R11", note: "clean" },
    { row: "R24", note: "clean" },
  ],
  parlay: { rows: ["R11", "R24"], targetFit: "in" as const },
  edge: 1.5,
  key_risk: "late injury report",
  confidence: 0.6,
  status: "ok" as const,
  row_risks: [
    { row: "R11", key_risk: "late injury report" },
    { row: "R24", key_risk: "line movement" },
  ],
};

const MANAGER_PROPOSE = {
  ui_title: "2-Leg Parlay",
  summary: "Legs R11 + R24.",
  analysis: "Legs R11 + R24.",
  picks: [{ row: "R11" }, { row: "R24" }],
  wageringPass: false,
  pass: false,
  criticApproved: true,
};

interface ProviderCapture {
  agentId: string;
  role: string;
  system: string;
  prompt: string;
}

let captures: ProviderCapture[] = [];
let fetchCalls: Array<{ url: string; method: string }> = [];
let rowMode: "stored" | "empty" = "stored";
let a1Card: any;
let a2Card: any;
let criticCard: any;
let managerCard: any;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("L94 control-plane read path", () => {
  beforeEach(() => {
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("MISTRAL_API_KEY", "");
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-key");
    vi.stubEnv("SWARM_VERDICT_V1", "");

    captures = [];
    fetchCalls = [];
    rowMode = "stored";
    a1Card = { ...PROPOSE_CARD, seat: "a1" };
    a2Card = { ...PASS_CARD, seat: "a2" };
    criticCard = CRITIC_APPROVE;
    managerCard = MANAGER_PROPOSE;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      fetchCalls.push({ url, method: String(init?.method || "GET") });
      if (url.includes("/rest/v1/swarm_guardrails")) {
        return jsonResponse(rowMode === "stored" ? [GUARDRAIL_ROW] : []);
      }
      if (url.includes("/rest/v1/swarm_skill_packs")) {
        return jsonResponse(rowMode === "stored" ? [SKILL_PACK_ROW] : []);
      }
      return jsonResponse([]);
    });
    (fetchSpy as any).mockName?.("l94-supabase-fetch");

    const register = (providerName: string, card: () => any, captureRole: "a1" | "a2" | "critic" | "manager") => {
      ProviderRegistry.register({
        providerName,
        async call(options: any) {
          captures.push({
            agentId: String(options.agentId || captureRole),
            role: String(options.role || ""),
            system: String(options.systemInstruction || ""),
            prompt: String(options.prompt || ""),
          });
          return JSON.stringify(card());
        },
      } as any);
    };
    register("l94-a1-mock", () => a1Card, "a1");
    register("l94-a2-mock", () => a2Card, "a2");
    register("l94-critic-mock", () => criticCard, "critic");
    register("l94-manager-mock", () => managerCard, "manager");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
  });

  async function runWorkflow(appId: string) {
    return executeSwarmWorkflow({
      task: "Build a 2-leg parlay from the board",
      data: DATA,
      forceFullSwarm: true,
      bypassCache: true,
      enableDeepAnalysis: true,
      scorecardMode: true,
      settings: {
        appId,
        agents: [MANAGER, A1, A2],
        critic: CRITIC,
        domain: "sports_analytics",
        disableFallback: true,
      },
    } as any);
  }

  it("applies live stored guardrails and skill packs to analyst, critic, and manager prompts", async () => {
    rowMode = "stored";
    (GUARDRAIL_ROW as any).app_id = "l94-stored-app";
    (SKILL_PACK_ROW as any).app_scope = ["l94-stored-app"];

    const result: any = await runWorkflow("l94-stored-app");

    expect(result.status).toBe("complete");
    const analystCaptures = captures.filter((c) => c.agentId === "a1" || c.agentId === "a2");
    expect(analystCaptures.length).toBeGreaterThanOrEqual(1);
    for (const capture of analystCaptures) {
      expect(capture.system).toContain("=== CONTROL-PLANE");
      expect(capture.system).toContain(GUARDRAIL_RULE);
      expect(capture.system).toContain("parlay-guard@1.0.0");
      expect(capture.system).toContain(PLAYBOOK_TEXT);
    }

    const criticCaptures = captures.filter((c) => c.agentId === "critic");
    expect(criticCaptures.length).toBeGreaterThanOrEqual(1);
    for (const capture of criticCaptures) {
      const text = `${capture.system}\n${capture.prompt}`;
      expect(text).toContain(GUARDRAIL_RULE);
      expect(text).toContain(PLAYBOOK_TEXT);
    }

    const managerCaptures = captures.filter((c) => c.agentId === "manager");
    expect(managerCaptures.length).toBeGreaterThanOrEqual(1);
    for (const capture of managerCaptures) {
      const text = `${capture.system}\n${capture.prompt}`;
      expect(text).toContain(GUARDRAIL_RULE);
      expect(text).toContain(PLAYBOOK_TEXT);
    }

    const supabaseCalls = fetchCalls.filter((call) => call.url.includes("example.supabase.co"));
    expect(supabaseCalls.length).toBeGreaterThanOrEqual(2);
    expect(supabaseCalls.every((call) => call.method === "GET")).toBe(true);
    expect(supabaseCalls.some((call) => call.url.includes("/rest/v1/swarm_guardrails"))).toBe(true);
    expect(supabaseCalls.some((call) => call.url.includes("/rest/v1/swarm_skill_packs"))).toBe(true);
  });

  it("safely runs without control-plane guidance when both tables are empty", async () => {
    rowMode = "empty";
    const result: any = await runWorkflow("l94-empty-app");

    expect(result.status).toBe("complete");
    expect(captures.length).toBeGreaterThanOrEqual(1);
    for (const capture of captures) {
      expect(capture.system).not.toContain("=== CONTROL-PLANE");
      expect(capture.prompt).not.toContain("=== CONTROL-PLANE");
    }
    const supabaseCalls = fetchCalls.filter((call) => call.url.includes("example.supabase.co"));
    expect(supabaseCalls.length).toBeGreaterThanOrEqual(2);
    expect(supabaseCalls.every((call) => call.method === "GET")).toBe(true);
  });
});
