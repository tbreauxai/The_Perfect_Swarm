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
import { TokenEstimator } from '../compression/tokenEstimator.ts';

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
    expect(limits.maxPromptChars).toBe(6_400);
    expect(limits.maxInputTokens).toBe(7_000);
    // ~1,700 tokens, under the critic char cap: rejected by the old 1,500-token guard, accepted now.
    const realSizedCriticPrompt = 'ab '.repeat(1_700);
    expect(criticPromptFitsProvider('groq', realSizedCriticPrompt)).toBe(true);
    // Explicit 2,500-token prompt at the top of the measured 1,800-2,500 range still fits.
    const topOfRange = 'a '.repeat(2_500).trim();
    expect(TokenEstimator.estimatePayloadTokens(topOfRange)).toBe(2_500);
    expect(criticPromptFitsProvider('groq', topOfRange)).toBe(true);
  });

  it('fits measured live 5,866-5,904-char compact critic prompts under the 6,400 critic cap', () => {
    for (const promptChars of [5_151, 5_189]) {
      const system = 's'.repeat(715);
      const prompt = 'p'.repeat(promptChars);
      expect(system.length + prompt.length).toBe(promptChars === 5_151 ? 5_866 : 5_904);
      expect(criticPromptFitsProvider('groq', prompt, system)).toBe(true);
    }
    expect(criticPromptFitsProvider('groq', 'p'.repeat(5_686), 's'.repeat(715))).toBe(false);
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
    const maxManagerResponse = {
      ui_title: 't'.repeat(120),
      summary: 's'.repeat(1600),
      analysis: 'a'.repeat(4000),
      picks: Array.from({ length: 8 }, () => ({
        row: 'r'.repeat(80),
        side: 's'.repeat(120),
        event_id: 'e'.repeat(120),
        eventId: 'i'.repeat(120),
        market: 'm'.repeat(80),
        confidence: '1'.repeat(20),
        win_probability: 0.5,
        reasons: Array.from({ length: 8 }, () => 'x'.repeat(240)),
        reason: 'y'.repeat(500),
        reasonSource: 'z'.repeat(120),
        note: 'n'.repeat(120)
      })),
      wageringPass: false,
      winProbability: 0.5,
      status: 'o'.repeat(40),
      reason: 'r'.repeat(500),
      scorecards: Array.from({ length: 30 }, () => ({
        seat: 's'.repeat(80),
        verdict: 'v'.repeat(80),
        notes: 'n'.repeat(800),
        scorecard: 'c'.repeat(800),
        key_risk: 'k'.repeat(400)
      })),
      components: [],
    };
    expect(ManagerResponseSchema.safeParse(maxManagerResponse).success).toBe(true);
    expect(ManagerResponseSchema.safeParse({ ...maxManagerResponse, picks: [{ row: 'R1', side: 's'.repeat(501) }] }).success).toBe(false);
    expect(ManagerResponseSchema.safeParse({ ...maxManagerResponse, scorecards: [{ notes: 'n'.repeat(801) }] }).success).toBe(false);
    const maxCriticCard = {
      seat: 'c'.repeat(80),
      picks: Array.from({ length: 8 }, () => ({ row: 'R1', note: 'n'.repeat(60), win_probability: 0.5 })),
      parlay: { rows: Array.from({ length: 30 }, () => 'R1'), targetFit: 'in' },
      edge: 1,
      key_risk: 'k'.repeat(120),
      confidence: 0.5,
      status: 'ok',
      row_risks: Array.from({ length: 30 }, () => ({ row: 'R1', key_risk: 'r'.repeat(120) })),
    };
    expect(CriticScorecardSchema.safeParse(maxCriticCard).success).toBe(true);
    expect(CriticScorecardSchema.safeParse({ ...maxCriticCard, seat: 'c'.repeat(81) }).success).toBe(false);
    expect(CriticScorecardSchema.safeParse({ ...maxCriticCard, parlay: { rows: Array.from({ length: 31 }, () => 'R1'), targetFit: 'in' } }).success).toBe(false);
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
