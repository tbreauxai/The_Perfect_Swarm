import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { GroqAdapter } from '../providers/groq.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { globalTokenBudgetManager } from '../loadBalancer.ts';
import {
  getSeatTargetParkReason,
  isProviderSchemaRejected,
  SEAT_PAGE_ATTEMPT_BUDGET,
} from '../seatChainPolicy.ts';

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const scorecardJson = (seat: string, row = 'R1') =>
  JSON.stringify({
    seat,
    picks: [{ row, win_probability: 0.61, note: 'market edge' }],
    key_risk: 'line move',
    confidence: 0.61,
    status: 'ok',
  });

const timeoutError = () =>
  Object.assign(new Error('[TIMEOUT] Provider request timed out after 45000ms.'), {
    reason: 'timeout',
    timeoutAbort: true,
  });

describe('proposer failover and attempt budget', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
  });

  afterEach(() => {
    ProviderRegistry.register(new GroqAdapter());
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('treats a schema rejection as fatal for that provider for the run and logs it once', async () => {
    let groqCalls = 0;
    let fallbackCalls = 0;
    ProviderRegistry.register({
      providerName: 'mock-schema-groq',
      async call() {
        groqCalls += 1;
        throw Object.assign(
          new Error('Groq API Error (400): response_format json_schema rejected: /properties/picks/items lacks additionalProperties'),
          { status: 400, formatRejection: true }
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'mock-schema-fallback',
      async call() {
        fallbackCalls += 1;
        return scorecardJson('a2');
      },
    } as any);

    const context = new SwarmContext();
    const a2 = new Agent(
      'Market Proposer',
      'openai/gpt-oss-120b',
      'mock-schema-groq' as any,
      'key',
      undefined,
      [{ provider: 'mock-schema-fallback' as any, modelName: 'fallback-model', apiKey: 'fb-key' }],
      lbStub,
      'a2'
    );
    a2.preserveFallbackOrder = true;

    const first: any = await a2.run('Propose market picks', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });
    expect(first.picks?.[0]?.row).toBe('R1');
    expect(groqCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    expect(isProviderSchemaRejected(context, 'mock-schema-groq')).toBe(true);
    expect(getSeatTargetParkReason(context, 'a2', 'mock-schema-groq', 'openai/gpt-oss-120b')).toBe('schema_rejected');

    const rejectedEvents = context.events.filter((e: any) => e.action === 'Schema Rejected Provider Parked');
    expect(rejectedEvents).toHaveLength(1);
    expect(rejectedEvents[0]?.output).toMatchObject({
      seat: 'a2',
      provider: 'mock-schema-groq',
      fatalForRun: true,
      reason: 'schema_rejected',
    });

    // A second page/run in the same run skips the schema-rejected provider without another call.
    const second: any = await a2.run('Propose market picks page 2', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });
    expect(second.picks?.[0]?.row).toBe('R1');
    expect(groqCalls).toBe(1);
    expect(fallbackCalls).toBe(2);
    expect(context.events.filter((e: any) => e.action === 'Schema Rejected Provider Parked')).toHaveLength(1);
    expect(
      context.events.some(
        (e: any) =>
          e.action === 'Provider Skipped' &&
          e.output?.reason === 'schema_rejected_for_run' &&
          e.output?.provider === 'mock-schema-groq'
      )
    ).toBe(true);
  });

  it('retries a schema rejection at most once per provider in the adapter, then marks the provider fatal', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: any, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(
          'Invalid schema for response_format: /properties/parlay must have additionalProperties false',
          { status: 400 }
        );
      })
    );
    let fallbackCalls = 0;
    ProviderRegistry.register({
      providerName: 'mock-groq-schema-fallback',
      async call() {
        fallbackCalls += 1;
        return scorecardJson('a2');
      },
    } as any);

    const context = new SwarmContext();
    const a2 = new Agent(
      'Market Proposer',
      'openai/gpt-oss-120b',
      'groq',
      'gsk-test',
      undefined,
      [{ provider: 'mock-groq-schema-fallback' as any, modelName: 'fallback-model', apiKey: 'fb-key' }],
      lbStub,
      'a2'
    );
    a2.preserveFallbackOrder = true;

    const first: any = await a2.run('Propose market picks', context, {
      responseMimeType: 'application/json',
      strictJsonSchema: true,
      responseJsonSchema: { type: 'object', properties: {}, additionalProperties: false },
      bypassCache: true,
    });
    expect(first.picks?.[0]?.row).toBe('R1');
    expect(fallbackCalls).toBe(1);
    // Initial json_schema request plus one json_object downgrade retry, and no more.
    const chatBodies = bodies.filter((body) => body && body.response_format);
    expect(chatBodies.length).toBe(2);
    expect(chatBodies[0]?.response_format?.type).toBe('json_schema');
    expect(chatBodies[1]?.response_format).toEqual({ type: 'json_object' });
    expect(isProviderSchemaRejected(context, 'groq')).toBe(true);

    await a2.run('Propose market picks page 2', context, {
      responseMimeType: 'application/json',
      strictJsonSchema: true,
      responseJsonSchema: { type: 'object', properties: {}, additionalProperties: false },
      bypassCache: true,
    });
    expect(bodies.filter((body) => body && body.response_format).length).toBe(2);
    expect(fallbackCalls).toBe(2);
    expect(context.events.filter((e: any) => e.action === 'Schema Rejected Provider Parked')).toHaveLength(1);
  });

  it('moves to the next model when a reply is cut off by max_tokens instead of retrying the same model', async () => {
    const calls: string[] = [];
    ProviderRegistry.register({
      providerName: 'mock-max-tokens-super',
      async call() {
        calls.push('super');
        throw Object.assign(
          new Error('[PARSE_FAILED:max_tokens] NVIDIA/nvidia/nemotron-3.5-super-vl-120b-a12b output truncated at finish_reason=length'),
          {
            parseFailed: true,
            truncatedJson: true,
            reason: 'max_tokens',
            finishReason: 'length',
          }
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'mock-max-tokens-next',
      async call() {
        calls.push('next');
        return scorecardJson('a2', 'R2');
      },
    } as any);

    const context = new SwarmContext();
    const a2 = new Agent(
      'Market Proposer',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'mock-max-tokens-super' as any,
      'nv-key',
      undefined,
      [{ provider: 'mock-max-tokens-next' as any, modelName: 'next-model', apiKey: 'next-key' }],
      lbStub,
      'a2'
    );
    a2.preserveFallbackOrder = true;

    const result: any = await a2.run('Propose market picks', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });
    expect(result.picks?.[0]?.row).toBe('R2');
    expect(calls).toEqual(['super', 'next']);
    expect(getSeatTargetParkReason(context, 'a2', 'mock-max-tokens-super', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe('max_tokens');
    expect(
      context.events.some(
        (e: any) =>
          e.action === 'Seat Model Skipped for Run' &&
          e.output?.reason === 'max_tokens' &&
          e.output?.provider === 'mock-max-tokens-super'
      )
    ).toBe(true);
  });

  it('caps total seat attempts per page under the fixed limit and reports why the seat gave up', async () => {
    const calls: string[] = [];
    const names = ['budget-p1', 'budget-p2', 'budget-p3', 'budget-p4'];
    for (const name of names) {
      ProviderRegistry.register({
        providerName: name,
        async call() {
          calls.push(name);
          throw timeoutError();
        },
      } as any);
    }

    const context = new SwarmContext();
    const a2 = new Agent(
      'Market Proposer',
      'model-1',
      names[0] as any,
      'key',
      undefined,
      names.slice(1).map((name) => ({ provider: name as any, modelName: `${name}-model`, apiKey: 'key' })),
      lbStub,
      'a2'
    );
    a2.preserveFallbackOrder = true;

    let failure: any;
    try {
      await a2.run('Propose market picks', context, {
        responseMimeType: 'application/json',
        bypassCache: true,
      });
    } catch (err) {
      failure = err;
    }

    expect(failure).toBeTruthy();
    expect(calls.length).toBeLessThanOrEqual(SEAT_PAGE_ATTEMPT_BUDGET);
    expect(calls.length).toBe(SEAT_PAGE_ATTEMPT_BUDGET);
    expect(String(failure.message)).toContain('seat_page_attempt_budget_exhausted');
    expect(failure.giveUpReason).toContain(`used ${SEAT_PAGE_ATTEMPT_BUDGET}/${SEAT_PAGE_ATTEMPT_BUDGET} attempts`);
    const exhausted = context.events.filter((e: any) => e.action === 'Seat Page Attempt Budget Exhausted');
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]?.output).toMatchObject({
      seat: 'a2',
      attempts: SEAT_PAGE_ATTEMPT_BUDGET,
      limit: SEAT_PAGE_ATTEMPT_BUDGET,
    });
    expect(String(exhausted[0]?.output?.reason)).toContain('timeout');
  });
});
