import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { Agent } from '../agent.ts';
import {
  criticPromptFitsProvider,
  resolveCriticPromptLimitInfo,
  buildManagerSystemForTarget
} from '../promptFitPolicy.ts';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { ManagerResponseSchema } from '../schemas.ts';
import { CriticScorecardSchema } from '../types.ts';
import { buildScorecardResponseSchema } from './scorecard.ts';

describe('manager guard, schema limits, and truncated JSON retry regressions', () => {
  beforeEach(() => {
    globalProviderLimiter.reset();
  });

  afterEach(() => {
    globalProviderLimiter.reset();
  });

  it('derives the manager system guard from the real prompt length instead of fixed reserves', () => {
    // Length is just under the NVIDIA char cap (32,000) and token cap (8,000), but the old
    // +600 char / +160 token reserves rejected it while the compact system (with the same
    // large frame) also exceeded the caps. Real prompt length accepts it.
    const sharedFrame = 'x'.repeat(31_500);
    const built = buildManagerSystemForTarget(
      { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
      sharedFrame,
      'SHORT_BASE'
    );
    expect(built).not.toBeNull();
    expect(built!.system.startsWith('SHORT_BASE')).toBe(true);
    expect(built!.system.length).toBeLessThanOrEqual(32_000);
  });

  it('raises the Groq critic guard above real critic prompt totals (~1,800-2,500 tokens)', () => {
    const limits = resolveCriticPromptLimitInfo({ provider: 'groq', modelName: 'openai/gpt-oss-120b' });
    expect(limits.maxPromptChars).toBe(8_000);
    expect(limits.maxInputTokens).toBe(2_350);
    // ~1,700 tokens, under the 2,350-token cap: rejected by the old 1,500-token guard, accepted now.
    const realSizedCriticPrompt = 'ab '.repeat(1_700);
    expect(criticPromptFitsProvider('groq', realSizedCriticPrompt)).toBe(true);
  });

  it('sets max lengths/items on manager and Groq critic scorecard output schemas', () => {
    const managerBlue = JSON.stringify(z.toJSONSchema(ManagerResponseSchema));
    expect(managerBlue).toContain('maxLength');
    expect(managerBlue).toContain('maxItems');
    const overlongTitle = ManagerResponseSchema.safeParse({
      ui_title: 't'.repeat(121),
      winProbability: null,
      components: []
    });
    expect(overlongTitle.success).toBe(false);
    const tooManyPicks = ManagerResponseSchema.safeParse({
      ui_title: 'ok',
      winProbability: null,
      picks: Array.from({ length: 9 }, () => 'R1'),
      components: []
    });
    expect(tooManyPicks.success).toBe(false);

    const groqCriticSchema = buildScorecardResponseSchema(CriticScorecardSchema, false, { includeLimits: true });
    expect(groqCriticSchema.properties.seat.maxLength).toBe(80);
    expect(groqCriticSchema.properties.picks.maxItems).toBe(8);
    expect(groqCriticSchema.properties.picks.items.properties.note.maxLength).toBe(60);
    expect(groqCriticSchema.properties.parlay.properties.rows.maxItems).toBe(8);
    expect(groqCriticSchema.properties.key_risk.maxLength).toBe(120);
    expect(groqCriticSchema.properties.row_risks.maxItems).toBe(30);
    expect(groqCriticSchema.properties.row_risks.items.properties.key_risk.maxLength).toBe(120);
    expect(JSON.stringify(groqCriticSchema)).toContain('maxLength');
    expect(JSON.stringify(groqCriticSchema)).toContain('maxItems');

    // Cohere-compatible default schema stays free of max keywords.
    const defaultSchema = buildScorecardResponseSchema(CriticScorecardSchema, false);
    expect(JSON.stringify(defaultSchema)).not.toContain('maxLength');
    expect(JSON.stringify(defaultSchema)).not.toContain('maxItems');
  });

  it('retries once on the same provider when a manager reply stops before the JSON closes', async () => {
    let calls = 0;
    const prompts: string[] = [];
    ProviderRegistry.register({
      providerName: 'mock-truncated-json-provider',
      async call(options: any) {
        calls += 1;
        prompts.push(String(options.prompt || ''));
        if (calls === 1) {
          return '{"ui_title":"Cut off","summary":"reply stopped before closing';
        }
        return JSON.stringify({
          ui_title: 'Recovered manager output',
          summary: 'Complete JSON reply.',
          picks: [],
          wageringPass: true,
          winProbability: null,
          components: []
        });
      }
    } as any);
    const agent = new Agent('Manager Node', 'mock-model', 'mock-truncated-json-provider', 'mock-key', undefined, [], undefined, 'manager');
    agent.disableFallback = true;
    const context = new SwarmContext();
    const result: any = await agent.run('Synthesize the full board.', context, {
      responseMimeType: 'application/json',
      zodSchema: ManagerResponseSchema,
      bypassCache: true
    });
    expect(calls).toBe(2);
    expect(result.ui_title).toBe('Recovered manager output');
    expect(context.events.some(event => event.action === 'Truncated JSON Retry')).toBe(true);
    expect(prompts[1]).toContain('previous reply stopped before the JSON object closed');
    expect(prompts[1]).toContain('closing brace');
  });
});
