import { afterEach, describe, expect, it } from 'vitest';
import {
  applyMorningProviderPolicy,
  getMorningPoolProviders,
  MORNING_GROQ_JUDGE_MODEL,
  MORNING_POOL_PROVIDERS
} from './morningProviders.ts';
import { resolveSwarmAgents } from './agentResolution.ts';
import { buildDefaultAgents } from '../morning/index.ts';
import { parseJudgmentV2 } from '../morning/judgment.ts';

describe('SWARM_MORNING_NO_GROQ_PRIMARY & MorningJudge <think> parsing', () => {
  const prevFlag = process.env.SWARM_MORNING_NO_GROQ_PRIMARY;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_MORNING_NO_GROQ_PRIMARY;
    } else {
      process.env.SWARM_MORNING_NO_GROQ_PRIMARY = prevFlag;
    }
  });

  it('1. flag off: preserves existing applyMorningProviderPolicy and MORNING_POOL_PROVIDERS behavior', () => {
    delete process.env.SWARM_MORNING_NO_GROQ_PRIMARY;
    expect(getMorningPoolProviders({})).toEqual(MORNING_POOL_PROVIDERS);

    const env = {
      GEMINI_API_KEY: 'g-key',
      GROQ_API_KEY: 'gsk-key',
      OPENROUTER_API_KEY: 'sk-or-v1-key',
      MISTRAL_API_KEY: 'm-key',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
      CLOUDFLARE_ACCOUNT_ID: 'cf-acct',
      NVIDIA_API_KEY: 'nv-key'
    };
    const settings: any = {
      responseSchema: 'morning_judge',
      geminiApiKey: env.GEMINI_API_KEY,
      groqApiKey: env.GROQ_API_KEY,
      openRouterApiKey: env.OPENROUTER_API_KEY,
      mistralApiKey: env.MISTRAL_API_KEY,
      cloudflareApiToken: env.CLOUDFLARE_API_TOKEN,
      cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID,
      nvidiaApiKey: env.NVIDIA_API_KEY
    };

    const out = applyMorningProviderPolicy(buildDefaultAgents(env), settings, {});
    expect(out.map(a => `${a.id}:${a.provider}/${a.model}`)).toEqual([
      'a1:gemini/gemini-3.1-flash-lite',
      'a2:groq/openai/gpt-oss-120b',
      'critic:groq/openai/gpt-oss-20b',
      `manager:groq/${MORNING_GROQ_JUDGE_MODEL}`
    ]);
  });

  it('2. flag="1": routes morning seats and judge to Cloudflare/NVIDIA/OpenRouter with zero Groq primary seats, keeping Groq as last-resort fallback', () => {
    process.env.SWARM_MORNING_NO_GROQ_PRIMARY = '1';
    const pool = getMorningPoolProviders();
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
    expect(out.find(a => a.id === 'critic')?.provider).toBe('cloudflare');
    expect(out.find(a => a.id === 'manager')?.provider).toBe('cloudflare');
    expect(out.find(a => a.id === 'manager')?.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');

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
    expect(nvOut.every(a => a.provider === 'nvidia')).toBe(true);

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

  it('3. interactive /api/swarm/analyze and /api/swarm/stream seat resolution is completely unaffected when flag="1"', () => {
    process.env.SWARM_MORNING_NO_GROQ_PRIMARY = '1';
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

  it('4. parseJudgmentV2 strips <think>...</think> wrappers containing braces before parsing v2 JSON', () => {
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
