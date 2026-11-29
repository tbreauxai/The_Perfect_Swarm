import { describe, expect, it, vi } from 'vitest';
import { ProviderLimiter } from './limiter.ts';

describe('S4: ProviderLimiter wait logging (TPM vs slot)', () => {
  it('logs provider, model, waitMs, and kind=TPM when wait > 0', async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const limiter = new ProviderLimiter(
      { groq: { concurrency: 1, minSpacingMs: 0, tokensPerMinute: 1000, maxInputTokens: 1000 } },
      () => nowMs,
      async (ms: number) => {
        sleeps.push(ms);
        nowMs += ms;
      }
    );

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await limiter.run(
        { provider: 'groq', model: 'openai/gpt-oss-120b', estTokens: 600, maxBudgetWaitMs: 60_000 },
        async () => 'ok1'
      );
      await limiter.run(
        { provider: 'groq', model: 'openai/gpt-oss-120b', estTokens: 600, maxBudgetWaitMs: 65_000 },
        async () => 'ok2'
      );

      expect(sleeps.length).toBe(1);
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[LimiterWait\] provider=groq model=openai\/gpt-oss-120b waitMs=\d+ kind=TPM/)
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('logs provider, model, waitMs, and kind=slot when waiting for a concurrency slot', async () => {
    let nowMs = 2_000_000;
    const limiter = new ProviderLimiter(
      { groq: { concurrency: 1, minSpacingMs: 0, tokensPerMinute: 10_000, maxInputTokens: 5000 } },
      () => nowMs,
      async (ms: number) => {
        nowMs += ms;
      }
    );

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    try {
      const p1 = limiter.run({ provider: 'groq', model: 'openai/gpt-oss-120b', estTokens: 100 }, async () => {
        await firstGate;
        return 'first';
      });
      const p2 = limiter.run({ provider: 'groq', model: 'openai/gpt-oss-120b', estTokens: 100, maxBudgetWaitMs: 5000 }, async () => 'second');

      await new Promise(r => setTimeout(r, 10));
      releaseFirst();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe('first');
      expect(r2).toBe('second');
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringMatching(/\[LimiterWait\] provider=groq model=openai\/gpt-oss-120b waitMs=\d+ kind=slot/)
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});
