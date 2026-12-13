import type { SeedManifest } from '../server/slimPayload.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import { createToolRegistryForApp, getAppProfile } from '../appProfiles.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { parseJsonSafe } from '../parser.ts';
import type { Provider } from '../types.ts';

export interface TriageToolCall {
  tool: string;
  parameters: Record<string, any>;
}

export interface TriagePlan {
  tool_calls: TriageToolCall[];
  reasoning: string;
  historical_lessons?: string[];
  candidate_id: string;
  game_id: string;
  sport: string;
  market_type: string;
}

export interface TriagePlannerOptions {
  provider?: Provider;
  modelName?: string;
  apiKey?: string;
  agent?: Agent;
  context?: SwarmContext;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  /**
   * Pre-fetched historical lessons. If not provided, the tenant-scoped
   * `get_historical_lessons` tool is queried when the app profile allows it.
   */
  lessons?: string[];
  /**
   * Tenant-scoped tools. Defaults to the fail-closed registry for `appId`.
   */
  toolRegistry?: ToolRegistry;
  /** App that owns the run, used only to build the default registry. */
  appId?: string;
}

const MAX_TOOL_BUDGET = 3;

/**
 * Extracts tools explicitly mandated or strongly signaled by routing lessons.
 */
export function extractMandatedTools(lessons: string[] = [], availableTools: Set<string>): string[] {
  const mandated = new Set<string>();
  const KNOWN_TOOLS = [
    'get_matchup_fundamentals',
    'get_injury_and_roster_delta',
    'get_player_prop_splits',
    'get_environment_and_weather',
    'get_market_movement',
    'get_historical_lessons'
  ];

  for (const lesson of lessons) {
    const text = lesson.toLowerCase();
    for (const tool of KNOWN_TOOLS) {
      if (availableTools.has(tool) && text.includes(tool.toLowerCase())) {
        mandated.add(tool);
      }
    }
    if ((text.includes('weather') || text.includes('wind') || text.includes('environment')) && availableTools.has('get_environment_and_weather')) {
      mandated.add('get_environment_and_weather');
    }
    if ((text.includes('injury') || text.includes('roster')) && availableTools.has('get_injury_and_roster_delta')) {
      mandated.add('get_injury_and_roster_delta');
    }
    if ((text.includes('market movement') || text.includes('steam') || text.includes('divergence')) && availableTools.has('get_market_movement')) {
      mandated.add('get_market_movement');
    }
    if ((text.includes('fundamentals') || text.includes('net margin') || text.includes('pace')) && availableTools.has('get_matchup_fundamentals')) {
      mandated.add('get_matchup_fundamentals');
    }
    if (text.includes('prop') && availableTools.has('get_player_prop_splits')) {
      mandated.add('get_player_prop_splits');
    }
  }

  return Array.from(mandated);
}

/**
 * Deterministic fallback planning logic based on SeedManifest flags and available tools.
 * Used when no LLM key is configured, during offline test runs, or on LLM JSON parse errors.
 */
export function buildDeterministicTriagePlan(
  manifest: SeedManifest,
  lessons: string[] = []
): TriagePlan {
  const available = new Set(manifest.available_tools.map((t) => t.trim()));
  const calls: TriageToolCall[] = [];

  // Step 0: Prioritize mandated tools identified from past post-mortems / routing rules
  const mandatedTools = extractMandatedTools(lessons, available);
  for (const tool of mandatedTools) {
    if (tool === 'get_environment_and_weather' && manifest.flags?.is_dome) continue;
    if (calls.some(c => c.tool === tool)) continue;
    if (calls.length >= MAX_TOOL_BUDGET) break;

    const params: Record<string, any> = { game_id: manifest.game_id };
    if (tool === 'get_market_movement') params.market_type = manifest.market_type;
    if (tool === 'get_matchup_fundamentals') params.window = 'L10';
    if (tool === 'get_player_prop_splits') {
      params.player_id = manifest.pricing.selection;
      params.stat_category = 'default';
      params.line = manifest.pricing.line;
    }
    calls.push({ tool, parameters: params });
  }

  // Rule 1: If active injury tags exist, prioritize injury delta
  if (calls.length < MAX_TOOL_BUDGET && manifest.flags?.has_active_injury_tags && available.has('get_injury_and_roster_delta')) {
    if (!calls.some(c => c.tool === 'get_injury_and_roster_delta')) {
      calls.push({
        tool: 'get_injury_and_roster_delta',
        parameters: { game_id: manifest.game_id }
      });
    }
  }

  // Rule 2: If player prop, prioritize player prop splits
  if (calls.length < MAX_TOOL_BUDGET && manifest.market_type === 'player_prop' && available.has('get_player_prop_splits')) {
    if (!calls.some(c => c.tool === 'get_player_prop_splits')) {
      calls.push({
        tool: 'get_player_prop_splits',
        parameters: {
          player_id: manifest.pricing.selection,
          stat_category: 'default',
          line: manifest.pricing.line
        }
      });
    }
  }

  // Rule 3: If not dome and within 48h, check weather/environment
  if (
    calls.length < MAX_TOOL_BUDGET &&
    !manifest.flags?.is_dome &&
    (manifest.flags?.hours_to_kickoff ?? 0) <= 48 &&
    available.has('get_environment_and_weather')
  ) {
    if (!calls.some(c => c.tool === 'get_environment_and_weather')) {
      calls.push({
        tool: 'get_environment_and_weather',
        parameters: { game_id: manifest.game_id, is_dome: false }
      });
    }
  }

  // Rule 4: Market movement (spread / total / moneyline steam)
  if (calls.length < MAX_TOOL_BUDGET && available.has('get_market_movement')) {
    if (!calls.some(c => c.tool === 'get_market_movement')) {
      calls.push({
        tool: 'get_market_movement',
        parameters: { game_id: manifest.game_id, market_type: manifest.market_type }
      });
    }
  }

  // Rule 5: Matchup fundamentals (pace, net margins)
  if (calls.length < MAX_TOOL_BUDGET && available.has('get_matchup_fundamentals')) {
    if (!calls.some(c => c.tool === 'get_matchup_fundamentals')) {
      calls.push({
        tool: 'get_matchup_fundamentals',
        parameters: { game_id: manifest.game_id, window: 'L10' }
      });
    }
  }

  // Enforce strict cap: at most 3 tool calls
  const finalCalls = calls.slice(0, MAX_TOOL_BUDGET);

  return {
    tool_calls: finalCalls,
    reasoning: `Deterministic triage based on manifest flags and routing rules (injury: ${manifest.flags.has_active_injury_tags}, dome: ${manifest.flags.is_dome}, market: ${manifest.market_type}, mandated: [${mandatedTools.join(', ')}]).`,
    historical_lessons: lessons,
    candidate_id: manifest.candidate_id,
    game_id: manifest.game_id,
    sport: manifest.sport,
    market_type: manifest.market_type
  };
}

/**
 * Hop 1 Triage Planner:
 * Analyzes SeedManifest + live historical lessons, selecting up to 3 tools from available_tools.
 */
export async function planTriage(
  manifest: SeedManifest,
  options?: TriagePlannerOptions
): Promise<TriagePlan> {
  const env = options?.env || (typeof process !== 'undefined' ? process.env : {});
  const context = options?.context || new SwarmContext();
  // P0-G: lessons are read through the tenant's scoped registry. A profile
  // without `tools.duelodds` does not hold the tool, so triage cannot read
  // another app's lessons and no app id is passed in by hand.
  const registry = options?.toolRegistry || createToolRegistryForApp(getAppProfile(options?.appId));

  // 1. Fetch historical lessons if not provided
  let lessons = options?.lessons || [];
  const lessonsTool = lessons.length === 0 ? registry.get('get_historical_lessons') : undefined;
  if (lessonsTool) {
    try {
      const lessonRes = await lessonsTool.execute(
        {
          sport: manifest.sport,
          market_type: manifest.market_type,
          tags: [
            manifest.flags.is_dome ? 'dome' : 'outdoor',
            manifest.flags.has_active_injury_tags ? 'injury' : 'healthy'
          ]
        },
        {
          env,
          fetchFn: options?.fetchFn
        }
      );
      const lessonRows = Array.isArray(lessonRes?.lessons) ? lessonRes.lessons : [];
      if (lessonRes?.success && lessonRows.length > 0) {
        lessons = lessonRows.map((l: any) => l.lesson || l.content || JSON.stringify(l));
      } else if (lessonRes && lessonRes.success === false) {
        console.warn(
          '[TriagePlanner] Historical lessons unavailable:',
          lessonRes.error || 'unknown_error',
          lessonRes.message || ''
        );
      }
    } catch {
      // Degrade gracefully if lessons fetch fails
    }
  }

  // 2. If no Agent or LLM provider configured, return deterministic triage plan
  const hasAgent = Boolean(options?.agent);
  const provider = options?.provider || (env.GEMINI_API_KEY ? 'gemini' : env.GROQ_API_KEY ? 'groq' : undefined);
  const apiKey = options?.apiKey || (provider === 'gemini' ? env.GEMINI_API_KEY : provider === 'groq' ? env.GROQ_API_KEY : undefined);

  if (!hasAgent && (!provider || !apiKey)) {
    return buildDeterministicTriagePlan(manifest, lessons);
  }

  // 3. Construct Planner Agent
  let agent = options?.agent;
  if (!agent && provider && apiKey) {
    const model = options?.modelName || (provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'llama-3.3-70b-versatile');
    agent = new Agent('Triage Planner', model, provider, apiKey);
  }

  if (!agent) {
    return buildDeterministicTriagePlan(manifest, lessons);
  }

  const lessonsPrompt = lessons.length > 0
    ? `\nMANDATORY DATA REQUIREMENTS FROM PAST LOSSES (ROUTING RULES):\n${lessons.map((l, i) => `RULE ${i + 1}: ${l}`).join('\n')}\nYou MUST prioritize and include tools mandated by these rules.`
    : '';

  const prompt = `You are the Hop 1 Triage Planner for an algorithmic sports betting swarm.
Analyze the Seed Manifest and select UP TO 3 tools to retrieve critical market context.

Seed Manifest:
- Candidate ID: ${manifest.candidate_id}
- Game ID: ${manifest.game_id}
- Sport: ${manifest.sport}
- Market: ${manifest.market_type}
- Pick: ${manifest.pricing.selection} (Odds: ${manifest.pricing.book_odds}, Fair Prob: ${manifest.pricing.fair_prob}, Line: ${manifest.pricing.line ?? 'N/A'})
- Flags: dome=${manifest.flags.is_dome}, hours_to_kickoff=${manifest.flags.hours_to_kickoff}, injuries=${manifest.flags.has_active_injury_tags}
- Available Tools Whitelist: ${JSON.stringify(manifest.available_tools)}
${lessonsPrompt}

Guardrail Rules:
1. Select AT MOST 3 tools total.
2. Select ONLY tools that exist in Available Tools Whitelist. Any tool not in the whitelist is forbidden.
3. If flags.is_dome is true, do NOT call get_environment_and_weather.
4. For all game-level tools, provide "game_id": "${manifest.game_id}".
5. Prioritize tools mandated by MANDATORY DATA REQUIREMENTS FROM PAST LOSSES.

Return ONLY a valid JSON object matching this schema:
{
  "tool_calls": [
    {
      "tool": "tool_name",
      "parameters": { ... }
    }
  ],
  "reasoning": "Concise 1-sentence reason for choosing these tools"
}`;

  try {
    const rawOutput = await agent.run(prompt, context, {
      responseMimeType: 'application/json',
      timeoutMs: 4000
    });

    const parsed = typeof rawOutput === 'string' ? parseJsonSafe(rawOutput) : rawOutput;
    if (parsed && Array.isArray(parsed.tool_calls)) {
      const available = new Set(manifest.available_tools.map((t) => t.trim()));
      const validatedCalls: TriageToolCall[] = [];

      for (const call of parsed.tool_calls) {
        if (!call || typeof call.tool !== 'string') continue;
        const toolName = call.tool.trim();
        // Whitelist enforcement
        if (!available.has(toolName)) continue;
        // Dome short-circuit enforcement
        if (manifest.flags.is_dome && toolName === 'get_environment_and_weather') continue;

        const params = typeof call.parameters === 'object' && call.parameters !== null ? call.parameters : {};
        // Ensure game_id is present if tool needs it
        if (!params.game_id && toolName !== 'get_historical_lessons') {
          params.game_id = manifest.game_id;
        }

        validatedCalls.push({
          tool: toolName,
          parameters: params
        });

        if (validatedCalls.length >= MAX_TOOL_BUDGET) break;
      }

      // Enforce mandated tools if missing and budget remains
      const mandated = extractMandatedTools(lessons, available);
      for (const mTool of mandated) {
        if (validatedCalls.length >= MAX_TOOL_BUDGET) break;
        if (mTool === 'get_environment_and_weather' && manifest.flags.is_dome) continue;
        if (!validatedCalls.some(c => c.tool === mTool)) {
          const mParams: Record<string, any> = { game_id: manifest.game_id };
          if (mTool === 'get_market_movement') mParams.market_type = manifest.market_type;
          if (mTool === 'get_matchup_fundamentals') mParams.window = 'L10';
          validatedCalls.push({ tool: mTool, parameters: mParams });
        }
      }

      if (validatedCalls.length > 0) {
        return {
          tool_calls: validatedCalls.slice(0, MAX_TOOL_BUDGET),
          reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : 'Selected via Hop 1 LLM planner',
          historical_lessons: lessons,
          candidate_id: manifest.candidate_id,
          game_id: manifest.game_id,
          sport: manifest.sport,
          market_type: manifest.market_type
        };
      }
    }
  } catch {
    // LLM call failed or timed out: fall back to deterministic plan
  }

  return buildDeterministicTriagePlan(manifest, lessons);
}
