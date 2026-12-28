import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CohereAdapter } from './cohere.ts';

describe('CohereAdapter', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('calls the OpenAI-compatible Cohere endpoint and parses chat.completion JSON', async () => {
        const adapter = new CohereAdapter();
        const fetchMock = vi.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
                id: 'chatcmpl-cohere-1',
                object: 'chat.completion',
                choices: [{ message: { role: 'assistant', content: 'Hello from Cohere' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
            })
        })) as any;
        globalThis.fetch = fetchMock;

        const result = await adapter.call({
            apiKey: 'Bearer co-test-key',
            modelName: 'command-a-03-2025',
            prompt: 'Say hello',
            systemInstruction: 'You are concise.'
        });

        expect(result).toBe('Hello from Cohere');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, any];
        expect(url).toBe('https://api.cohere.ai/compatibility/v1/chat/completions');
        expect(init.method).toBe('POST');
        expect(init.headers.Authorization).toBe('Bearer co-test-key');
        const body = JSON.parse(init.body);
        expect(body.model).toBe('command-a-03-2025');
        expect(body.messages).toEqual([
            { role: 'system', content: 'You are concise.' },
            { role: 'user', content: 'Say hello' }
        ]);
    });

    it('rejects a missing API key before calling fetch', async () => {
        const adapter = new CohereAdapter();
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock as any;

        await expect(adapter.call({
            apiKey: '',
            modelName: 'command-a-03-2025',
            prompt: 'Hello'
        })).rejects.toThrow(/Missing Cohere API Key/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('formats structured Cohere 429 errors with rate-limit diagnostics', async () => {
        const adapter = new CohereAdapter();
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 429,
            headers: new Headers(),
            text: async () => JSON.stringify({ message: 'You are rate limited. Please try again later.' })
        }) as any;

        await expect(adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Hello'
        })).rejects.toThrow(/\[RATE_LIMIT_429\] Cohere API rate limit exceeded: You are rate limited\. Please try again later\./);
    });

    it('formats plain-text 429 errors cleanly', async () => {
        const adapter = new CohereAdapter();
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 429,
            headers: new Headers(),
            text: async () => 'Too Many Requests'
        }) as any;

        await expect(adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Hello'
        })).rejects.toThrow(/\[RATE_LIMIT_429\] Cohere API rate limit exceeded: Too Many Requests/);
    });

    it('formats 5xx errors as server errors', async () => {
        const adapter = new CohereAdapter();
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            headers: new Headers(),
            text: async () => 'Service unavailable'
        }) as any;

        await expect(adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Hello'
        })).rejects.toThrow(/\[SERVER_ERROR_503\] Cohere server error: Service unavailable/);
    });

    it('L85: sends scorecard JSON schema as response_format.json_schema', async () => {
        const adapter = new CohereAdapter();
        const bodies: any[] = [];
        globalThis.fetch = vi.fn(async (_url: string, opts: any) => {
            bodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"a1"}' }, finish_reason: 'stop' }]
                })
            };
        }) as any;
        const schema = {
            type: 'object',
            properties: {
                parlay: {
                    type: 'object',
                    properties: {
                        rows: { type: 'array', items: { type: 'string' } },
                        targetFit: { type: 'string', enum: ['in', 'near', 'none'] }
                    },
                    required: ['rows', 'targetFit']
                }
            },
            required: ['parlay']
        };
        await adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Generate JSON scorecard',
            config: { responseMimeType: 'application/json', responseJsonSchema: schema }
        });
        expect(bodies).toHaveLength(1);
        expect(bodies[0].response_format).toEqual({ type: 'json_schema', json_schema: { name: 'swarm_response', schema } });
        expect(bodies[0].response_format.json_schema.schema.properties.parlay.required).toEqual(['rows', 'targetFit']);
        expect(bodies[0].response_format.json_schema.schema.properties.parlay.properties.targetFit.enum).toEqual(['in', 'near', 'none']);
    });

    it('strips maxLength and maxItems from the response schema before sending to Cohere', async () => {
        const adapter = new CohereAdapter();
        const bodies: any[] = [];
        globalThis.fetch = vi.fn(async (_url: string, opts: any) => {
            bodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"a1","picks":[]}' }, finish_reason: 'stop' }]
                })
            };
        }) as any;
        const schema = {
            type: 'object',
            properties: {
                seat: { type: 'string', maxLength: 80 },
                picks: { type: 'array', maxItems: 8, items: { type: 'object', properties: { row: { type: 'string', maxLength: 12 } } } }
            },
            required: ['seat', 'picks']
        };
        await adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Return JSON',
            config: { responseMimeType: 'application/json', responseJsonSchema: schema }
        });
        const sent = bodies[0].response_format.json_schema.schema;
        expect(JSON.stringify(sent)).not.toContain('maxLength');
        expect(JSON.stringify(sent)).not.toContain('maxItems');
        expect(sent.properties.seat).toEqual({ type: 'string' });
        expect(sent.properties.picks.type).toBe('array');
        // The caller's schema object is not mutated.
        expect(schema.properties.seat.maxLength).toBe(80);
    });

    it('downgrades json_schema to json_object in one retry and stops on the second 400', async () => {
        const adapter = new CohereAdapter();
        const bodies: any[] = [];
        const schema = { type: 'object', properties: { seat: { type: 'string' } }, required: ['seat'] };
        globalThis.fetch = vi.fn(async (_url: string, opts: any) => {
            bodies.push(JSON.parse(opts.body));
            if (bodies.length <= 2) {
                const detail = bodies.length === 1
                    ? 'response_format json_schema is not supported'
                    : 'response_format json_object is not supported';
                return {
                    ok: false,
                    status: 400,
                    headers: new Headers(),
                    clone: () => ({ text: async () => detail }),
                    text: async () => detail
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"critic"}' }, finish_reason: 'stop' }]
                })
            };
        }) as any;

        await expect(adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Return JSON',
            config: { responseMimeType: 'application/json', responseJsonSchema: schema, strictJsonSchema: true }
        })).rejects.toThrow(/Cohere API Error \(400\): response_format json_object is not supported/);

        expect(bodies).toHaveLength(2);
        expect(bodies[0].response_format.type).toBe('json_schema');
        expect(bodies[1].response_format).toEqual({ type: 'json_object' });
    });

    it('retries without response_format when JSON mode gets a 400 format rejection', async () => {
        const adapter = new CohereAdapter();
        const bodies: any[] = [];
        globalThis.fetch = vi.fn(async (_url: string, opts: any) => {
            bodies.push(JSON.parse(opts.body));
            if (bodies.length === 1) {
                return {
                    ok: false,
                    status: 400,
                    headers: new Headers(),
                    clone: () => ({ text: async () => 'Unsupported parameter: response_format' }),
                    text: async () => 'Unsupported parameter: response_format'
                };
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }]
                })
            };
        }) as any;

        const result = await adapter.call({
            apiKey: 'co-key',
            modelName: 'command-a-03-2025',
            prompt: 'Return JSON',
            config: { responseMimeType: 'application/json' }
        });

        expect(result).toBe('{"ok":true}');
        expect(bodies).toHaveLength(2);
        expect(bodies[0].response_format).toEqual({ type: 'json_object' });
        expect(bodies[1].response_format).toBeUndefined();
    });
});
