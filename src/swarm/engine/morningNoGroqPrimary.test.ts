import { describe, expect, it } from 'vitest';
import {
  applyMorningProviderPolicy,
  getMorningPoolProviders,
  MORNING_GROQ_JUDGE_MODEL,
  MORNING_POOL_PROVIDERS
} from './morningProviders.ts';
import { resolveSwarmAgents } from './agentResolution.ts';
import { buildDefaultAgents } from '../morning/index.ts';
import { parseJudgmentV2 } from '../morning/judgment.ts';

describe('Morning non-Groq primary routing (always-on) & MorningJudge <think> parsing', () => {
  it('1. routes morning seats and judge to Cloudflare/NVIDIA/OpenRouter with zero Groq primary seats, keeping Groq as last-resort fallback', () => {
    const pool = getMorningPoolProviders();
    expect(pool).toEqual(MORNING_POOL_PROVIDERS);
    expect(pool[0]).toBe('cloudflare');
    expect(pool[1]).toBe('nvidia');
    expect(pool[2]).toBe('openrouter');
    expect(pool[pool.length - 1]).toBe('groq');

    const allSettings: any = {
      responseSchema: 'morning_judge',
      geminiApiKey: 'g-key',
      groqApiKey: 'gsk-key',
      openRouterApiKey: 'sk-or-v1-key',
      mistralApiKey: 'm-key',
      cloudflareApiToken: 'cf-tok',
      cloudflareAccountId: 'cf-acct',
      nvidiaApiKey: 'nv-key'
    };
    const agents = buildDefaultAgents({
      GEMINI_API_KEY: 'g-key',
      GROQ_API_KEY: 'gsk-key',
      OPENROUTER_API_KEY: 'sk-or-v1-key',
      MISTRAL_API_KEY: 'm-key'
    });
    const out = applyMorningProviderPolicy(agents, allSettings);
    expect(out.some(a => a.provider === 'groq')).toBe(false);
    expect(out.find(a => a.id === 'a2')?.provider).toBe('cloudflare');
    expect(out.find(a => a.id === 'a2')?.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    expect(out.find(a => a.id === 'critic')?.provider).toBe('nvidia');
    expect(out.find(a => a.id === 'critic')?.model).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(out.find(a => a.id === 'manager')?.provider).toBe('openrouter');
    expect(out.find(a => a.id === 'manager')?.model).toBe('meta-llama/llama-3.3-70b-instruct:free');
    expect(new Set(out.map(a => `${a.provider}/${a.model}`)).size).toBe(out.length);

    // NVIDIA priority when Cloudflare is absent
    const nvSettings: any = {
      responseSchema: 'morning_judge',
      groqApiKey: 'gsk-key',
      nvidiaApiKey: 'nv-key',
      openRouterApiKey: 'sk-or-v1-key'
    };
    const nvOut = applyMorningProviderPolicy(
      [
        { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        { id: 'manager', role: 'GodView Compiler', provider: 'groq', model: 'openai/gpt-oss-120b' }
      ],
      nvSettings
    );
    expect(nvOut.map(a => `${a.id}:${a.provider}/${a.model}`)).toEqual([
      'a2:nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      'manager:openrouter/meta-llama/llama-3.3-70b-instruct:free'
    ]);
    expect(new Set(nvOut.map(a => `${a.provider}/${a.model}`)).size).toBe(nvOut.length);

    // Groq last-resort fallback when only Groq has a key
    const groqOnlySettings: any = {
      responseSchema: 'morning_judge',
      groqApiKey: 'gsk-key'
    };
    const groqOnlyOut = applyMorningProviderPolicy(
      [
        { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        { id: 'manager', role: 'GodView Compiler', provider: 'groq', model: MORNING_GROQ_JUDGE_MODEL }
      ],
      groqOnlySettings
    );
    expect(groqOnlyOut.map(a => `${a.id}:${a.provider}/${a.model}`)).toEqual([
      'a2:groq/openai/gpt-oss-20b',
      `manager:groq/${MORNING_GROQ_JUDGE_MODEL}`
    ]);
  });

  it('2. interactive /api/swarm/analyze and /api/swarm/stream seat resolution is completely unaffected', () => {
    const interactiveSettings: any = {
      groqApiKey: 'gsk-key',
      geminiApiKey: 'g-key',
      cloudflareApiToken: 'cf-tok',
      cloudflareAccountId: 'cf-acct',
      agents: [
        { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.8-flash' },
        { id: 'manager', role: 'GodView Compiler', provider: 'groq', model: 'openai/gpt-oss-120b' }
      ]
    };

    const resolved = resolveSwarmAgents(interactiveSettings, undefined);
    expect(resolved.managerAgent.provider).toBe('groq');
    expect(resolved.managerAgent.modelName).toBe('openai/gpt-oss-120b');
    expect(resolved.analysts[0]?.provider).toBe('gemini');
    expect(resolved.analysts[0]?.modelName).toBe('gemini-3.8-flash');
  });

  it('3. parseJudgmentV2 strips <think>...</think> wrappers containing braces before parsing v2 JSON', () => {
    const rawWithThink = `<think>
Let's check { "rough": 1 } and weigh home vs away.
</think>
{
  "schemaVersion": 2,
  "eventId": "nfl-1",
  "sport": "americanfootball_nfl",
  "side": "home",
  "projMargin": 4.5,
  "projTotal": 47.5,
  "totalLean": "over",
  "confidence": 0.68,
  "reasons": ["Home offense leads EPA/play over last 5 games."]
}`;

    const res = parseJudgmentV2(rawWithThink, { eventId: 'nfl-1', sport: 'americanfootball_nfl' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.judgment.projMargin).toBe(4.5);
      expect(res.judgment.projTotal).toBe(47.5);
      expect(res.judgment.side).toBe('home');
    }
  });
});
