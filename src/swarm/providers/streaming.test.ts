import { describe, it, expect, afterEach, vi } from 'vitest';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { GeminiAdapter } from './gemini.ts';
import { NvidiaAdapter } from './nvidia.ts';

const encoder = new TextEncoder();

function sseEvent(payload: any): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function openAiConfig(overrides: Record<string, any> = {}) {
  return {
    providerName: 'nvidia',
    providerLabel: 'NVIDIA',
    endpoint: 'https://example.test/v1/chat/completions',
    apiKey: 'test-key',
    modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    messages: [{ role: 'user', content: 'Audit' }],
    maxTokens: 12000,
    isJson: true,
    timeoutMs: 150_000,
    ...overrides,
  };
}

function openAiOptions(config: Record<string, any> = {}) {
  return {
    modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    prompt: 'Audit',
    apiKey: 'test-key',
    role: 'Risk Critic',
    agentId: 'critic',
    config: { responseMimeType: 'application/json', noRetry: true, ...config },
  } as any;
}

function makeDelayedSseResponse(
  events: Array<{ delayMs: number; data: string }>,
  opts: { keepOpenAfter?: boolean } = {}
): { response: Response; getCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let at = 0;
      for (const event of events) {
        at += event.delayMs;
        const send = () => {
          try {
            controller.enqueue(encoder.encode(event.data));
          } catch {
            // Stream already closed/cancelled.
          }
        };
        if (at === 0) send();
        else setTimeout(send, at);
      }
      if (!opts.keepOpenAfter) {
        setTimeout(() => {
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        }, at + 5);
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
  return { response, getCancelled: () => cancelled };
}

describe('Stage 2 streaming providers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not abort a 60s reasoning-only stream inside a 150s ceiling while chunks keep arriving', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events: Array<{ delayMs: number; data: string }> = [
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { reasoning_content: 'thinking-0 ' } }] }) },
    ];
    for (let i = 1; i <= 11; i++) {
      events.push({
        delayMs: 5_000,
        data: sseEvent({ choices: [{ delta: { reasoning_content: `thinking-${i} ` } }] }),
      });
    }
    events.push({
      delayMs: 5_000,
      data: sseEvent({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }),
    });
    const { response } = makeDelayedSseResponse(events);
    const fetchMock = vi.fn(async (_url: string, init: any) => {
      expect(JSON.parse(init.body).stream).toBe(true);
      return response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    const expectation = expect(promise).resolves.toBe('{"ok":true}');
    await vi.advanceTimersByTimeAsync(61_000);
    await expectation;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.map((args) => args.join(' '));
    expect(lines.some((line) => line.includes('[stream-path]') && line.includes('path=stream'))).toBe(true);
  });

  it('trips the 15s chunk-idle timeout when a stream goes silent after one chunk', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = [
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { reasoning_content: 'first' } }] }) },
    ];
    const { response } = makeDelayedSseResponse(events, { keepOpenAfter: true });
    vi.stubGlobal('fetch', vi.fn(async () => response));
    const adapter = new NvidiaAdapter();
    const promise = adapter.call({
      modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      prompt: 'Audit',
      apiKey: 'nvapi-test',
      role: 'Risk Critic',
      agentId: 'critic',
      config: { responseMimeType: 'application/json', noRetry: true },
    } as any);
    const expectation = expect(promise).rejects.toThrow(/\[TIMEOUT\].*idle.*15000ms/i);
    await vi.advanceTimersByTimeAsync(16_000);
    await expectation;
  });

  it('reassembles streamed reasoning and content into the same parsed JSON as the unary path', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const json = '{"summary":"edge","picks":[{"id":"leg-1","odds":-110}]}';
    const chunks = [
      sseEvent({ choices: [{ delta: { reasoning_content: 'hidden ' } }] }),
      sseEvent({ choices: [{ delta: { reasoning: 'more hidden ' } }] }),
      sseEvent({ choices: [{ delta: { content: json.slice(0, 12) } }] }),
      sseEvent({ choices: [{ delta: { content: json.slice(12, 34) } }] }),
      sseEvent({ choices: [{ delta: { content: json.slice(34) } }] }),
      sseEvent({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
      sseEvent('[DONE]'),
    ];
    const { response } = makeDelayedSseResponse(chunks.map((data) => ({ delayMs: 0, data })));
    vi.stubGlobal('fetch', vi.fn(async () => response));
    const streamed = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: json }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );
    const unary = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    expect(streamed).toBe(unary);
    expect(streamed).toBe(json);
  });

  it('enforces the visible answer cap from first visible content, not from reasoning tokens', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reasoningChunks = Array.from({ length: 5 }, (_, i) =>
      sseEvent({ choices: [{ delta: { reasoning_content: 'x'.repeat(400) } }] })
    );
    const visibleChunks = [sseEvent({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] })];
    const { response } = makeDelayedSseResponse(
      [...reasoningChunks, ...visibleChunks].map((data) => ({ delayMs: 0, data }))
    );
    vi.stubGlobal('fetch', vi.fn(async () => response));
    const ok = await executeOpenAiCompatibleChat(
      openAiOptions({ maxTokensCap: 10, __visibleAnswerCap: 10 }),
      openAiConfig({ maxTokens: 12000, visibleAnswerCap: 10 })
    );
    expect(ok).toBe('{"ok":true}');

    const hugeContent = '{"a":"' + 'y'.repeat(400) + '"';
    const hugeStream = makeDelayedSseResponse([
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { content: hugeContent } }] }) },
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { content: '"}' }, finish_reason: 'stop' }] }) },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => hugeStream.response));
    await expect(
      executeOpenAiCompatibleChat(
        openAiOptions({ maxTokensCap: 5, __visibleAnswerCap: 5 }),
        openAiConfig({ maxTokens: 12000, visibleAnswerCap: 5 })
      )
    ).rejects.toThrow(/PARSE_FAILED:max_tokens/);
    expect(hugeStream.getCancelled()).toBe(true);
  });

  it('parses usage from the final streamed chunk after the visible JSON completes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onTokenUsage = vi.fn();
    const events = [
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { reasoning_content: 'hidden thought ' } }] }) },
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { content: '{"ok":true}' } }] }) },
      { delayMs: 20, data: sseEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }) },
      {
        delayMs: 20,
        data: sseEvent({
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 37,
            total_tokens: 137,
            completion_tokens_details: { reasoning_tokens: 29 },
          },
        }),
      },
      { delayMs: 10, data: sseEvent('[DONE]') },
    ];
    const { response } = makeDelayedSseResponse(events);
    vi.stubGlobal('fetch', vi.fn(async () => response));
    const result = await executeOpenAiCompatibleChat(
      { ...openAiOptions(), onTokenUsage },
      openAiConfig()
    );
    expect(result).toBe('{"ok":true}');
    expect(onTokenUsage).toHaveBeenCalledWith({
      promptTokens: 100,
      completionTokens: 37,
      reasoningTokens: 29,
      totalTokens: 137,
    });
    const shapeLine = warn.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('[seat-shape]'))
      .at(-1);
    expect(shapeLine).toContain('stream=true');
    expect(shapeLine).toContain('finishReason=stop completionTokens=37 thoughtsTokenCount=29');
  });

  it('logs explicit unavailable usage instead of zeros when a stream sends no usage', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onTokenUsage = vi.fn();
    const events = [
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { reasoning_content: 'hidden thought ' } }] }) },
      { delayMs: 0, data: sseEvent({ choices: [{ delta: { content: '{"ok":true}' } }] }) },
      { delayMs: 5, data: sseEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }) },
      { delayMs: 5, data: sseEvent('[DONE]') },
    ];
    const { response } = makeDelayedSseResponse(events);
    vi.stubGlobal('fetch', vi.fn(async () => response));
    const result = await executeOpenAiCompatibleChat(
      { ...openAiOptions(), onTokenUsage },
      openAiConfig()
    );
    expect(result).toBe('{"ok":true}');
    expect(onTokenUsage).not.toHaveBeenCalled();
    const lines = warn.mock.calls.map((args) => args.join(' '));
    expect(lines.some((line) =>
      line.includes('[stream-usage]') && line.includes('provider=nvidia') && line.includes('usage=unavailable')
    )).toBe(true);
    const shapeLine = lines.filter((line) => line.includes('[seat-shape]')).at(-1);
    expect(shapeLine).toContain('completionTokens=unknown thoughtsTokenCount=unknown');
  });

  it('closes the stream after the usage grace when the visible JSON is balanced and complete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let laterChunkSent = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseEvent({ choices: [{ delta: { content: '{"ok":true}' } }] })));
        setTimeout(() => {
          laterChunkSent = true;
          try {
            controller.enqueue(encoder.encode(sseEvent({ choices: [{ delta: { content: 'trailing' } }] })));
          } catch {
            // Cancelled early as expected.
          }
        }, 1_000);
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    );
    const result = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    expect(result).toBe('{"ok":true}');
    expect(laterChunkSent).toBe(false);
  });

  it('falls back to unary once when a provider returns 400 stream unsupported', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Streaming is not supported for this model' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn');
    const result = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    expect(result).toBe('{"ok":true}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0].stream).toBe(true);
    expect(bodies[1].stream).toBe(false);
    const lines = warn.mock.calls.map((args) => args.join(' '));
    expect(lines.some((line) => line.includes('[stream-fallback]'))).toBe(true);
    expect(lines.some((line) => line.includes('[stream-path]') && line.includes('path=unary_fallback'))).toBe(true);
  });

  it('sends stream_options.include_usage and strips it on a 400 retry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: stream_options' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const sse = sseEvent({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) + sseEvent('[DONE]');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    expect(result).toBe('{"ok":true}');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].stream_options).toEqual({ include_usage: true });
    expect(bodies[1].stream_options).toBeUndefined();
    expect(bodies[1].response_format).toEqual({ type: 'json_object' });
  });

  it('rejects a Cloudflare one-token SSE stream with no finish reason as incomplete_stream', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sse = sseEvent({ response: 'x' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));

    await expect(executeOpenAiCompatibleChat(openAiOptions(), openAiConfig()))
      .rejects.toThrow(/\[PARSE_FAILED:incomplete_stream\].*x/);
  });

  it('accepts Cloudflare chunk.response text when a later chunk has a finish reason', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sse = sseEvent({ response: '{"ok":' }) + sseEvent({ response: 'true}', finish_reason: 'stop' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));

    const result = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    expect(result).toBe('{"ok":true}');
  });

  it('logs expanded [seat-shape] streaming fields', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sse = sseEvent({ choices: [{ delta: { reasoning_content: 'hidden ' } }] })
      + sseEvent({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 12 } } })
      + sseEvent('[DONE]');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));

    const result = await executeOpenAiCompatibleChat(openAiOptions(), openAiConfig());
    expect(result).toBe('{"ok":true}');
    const shape = warn.mock.calls.map((args) => args.join(' ')).filter((line) => line.includes('[seat-shape]')).at(-1) || '';
    expect(shape).toMatch(/ttftMs=\d+/);
    expect(shape).toMatch(/firstVisibleMs=\d+/);
    expect(shape).toContain('thinkingTokens=12');
    expect(shape).toMatch(/visibleTokens=\d+/);
    expect(shape).toMatch(/thinkingTokPerSec=\d/);
    expect(shape).toMatch(/stopTrigger=(json_complete|finish_reason)/);
  });

  it('Gemini streams thought parts separately, reassembles visible JSON, and closes early', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chunks = [
      { candidates: [{ content: { parts: [{ text: 'hidden thought', thought: true }] } }] },
      { candidates: [{ content: { parts: [{ text: '{"ok":' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'true}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 20 } },
    ];
    let yielded = 0;
    const generateContentStream = vi.fn(async () => (async function* () {
      for (const chunk of chunks) {
        yielded += 1;
        yield chunk;
      }
    })());
    const generateContent = vi.fn();
    const adapter = new GeminiAdapter();
    const result = await adapter.call({
      modelName: 'gemini-4-helium',
      prompt: 'Audit',
      apiKey: 'fake-key',
      role: 'Risk Critic',
      agentId: 'critic',
      aiClient: { models: { generateContent, generateContentStream } } as any,
      config: { responseMimeType: 'application/json', maxTokens: 2000, thinkingLevel: 'high' },
    });
    expect(result).toBe('{"ok":true}');
    expect(generateContent).not.toHaveBeenCalled();
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(yielded).toBeGreaterThanOrEqual(1);
  });
});
