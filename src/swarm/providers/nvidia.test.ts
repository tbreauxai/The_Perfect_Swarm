import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NvidiaAdapter, NVIDIA_ULTRA_TIMEOUT_MS, NVIDIA_ULTRA_MIN_TIMEOUT_MS, NVIDIA_ULTRA_MAX_TIMEOUT_MS, QUANT_NVIDIA_TIMEOUT_MS, MARKET_NVIDIA_TIMEOUT_MS, NVIDIA_REASONING_SEAT_TIMEOUT_MS, NVIDIA_SUPER_FALLBACK_TIMEOUT_MS, NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS } from './nvidia.ts';
import { ProviderRegistry } from './registry.ts';
import { NVIDIA_SEAT_MAX_OUTPUT_TOKENS } from '../capabilityRegistry.ts';

describe('NvidiaAdapter', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('is registered in ProviderRegistry', () => {
        const adapter = ProviderRegistry.get('nvidia');
        expect(adapter).toBeInstanceOf(NvidiaAdapter);
        expect(adapter.providerName).toBe('nvidia');
    });

    it('sends response_format: { type: "json_object" } when responseMimeType is application/json', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;

        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"status":"ok"}' } }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Output json',
            config: { responseMimeType: 'application/json' }
        });

        expect(capturedBody).not.toBeNull();
        expect(capturedBody.response_format).toEqual({ type: 'json_object' });
        expect(capturedBody.model).toBe('nvidia/llama-3.3-nemotron-super-49b-v1.5');
        expect(result).toBe('{"status":"ok"}');
    });

    it('omits response_format when responseMimeType is not application/json', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;

        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: 'Prose response' } }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Say hello'
        });

        expect(capturedBody).not.toBeNull();
        expect(capturedBody.response_format).toBeUndefined();
        expect(result).toBe('Prose response');
    });

    it('throws error when API key is missing', async () => {
        const adapter = new NvidiaAdapter();
        await expect(adapter.call({
            apiKey: '',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Test'
        })).rejects.toThrow('Missing NVIDIA API Key.');
    });

    it('handles 429 rate limit error', async () => {
        const adapter = new NvidiaAdapter();
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 429,
            headers: new Headers(),
            text: async () => 'Rate limit exceeded'
        } as any);

        await expect(adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Test'
        })).rejects.toThrow(/\[RATE_LIMIT_429\] NVIDIA rate limit: Rate limit exceeded/);
    });

    it('handles 500 server error', async () => {
        const adapter = new NvidiaAdapter();
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: false,
            status: 500,
            headers: new Headers(),
            text: async () => 'Internal server error'
        } as any);

        await expect(adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Test'
        })).rejects.toThrow(/\[SERVER_ERROR_500\] NVIDIA: Internal server error/);
    });

    it('retries without response_format if model returns 400 format error', async () => {
        const adapter = new NvidiaAdapter();
        const callBodies: any[] = [];

        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            const body = JSON.parse(opts.body);
            callBodies.push(body);
            if (callBodies.length === 1) {
                return {
                    ok: false,
                    status: 400,
                    clone: () => ({
                        text: async () => 'Unsupported parameter: response_format'
                    }),
                    text: async () => 'Unsupported parameter: response_format'
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"status":"ok_retry"}' } }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Output json',
            config: { responseMimeType: 'application/json' }
        });

        expect(callBodies.length).toBe(2);
        expect(callBodies[0].response_format).toEqual({ type: 'json_object' });
        expect(callBodies[1].response_format).toBeUndefined();
        expect(result).toBe('{"status":"ok_retry"}');
    });

    it('retries once on timeout and succeeds if second attempt finishes', async () => {
        const adapter = new NvidiaAdapter();
        let attempts = 0;

        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            if (attempts === 1) {
                const err = new Error('Request timed out');
                err.name = 'TimeoutError';
                throw err;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: 'Recovered after timeout' } }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Test'
        });

        expect(attempts).toBe(2);
        expect(result).toBe('Recovered after timeout');
    });

    it('throws [TIMEOUT] if both timeout attempts fail', async () => {
        const adapter = new NvidiaAdapter();
        let attempts = 0;

        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            const err = new Error('Request timed out');
            err.name = 'TimeoutError';
            throw err;
        });

        await expect(adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/llama-3.3-nemotron-super-49b-v1.5',
            prompt: 'Test'
        })).rejects.toThrow(/\[TIMEOUT\] NVIDIA request timed out/);

        expect(attempts).toBe(2);
    });

    it('gives NVIDIA Ultra a 60-90s timeout (default 75s) and retries a timeout once', async () => {
        const adapter = new NvidiaAdapter();
        const capturedTimeouts: number[] = [];
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        let attempts = 0;
        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            if (attempts === 1) {
                const err = new Error('Request timed out');
                err.name = 'TimeoutError';
                throw err;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ choices: [{ message: { content: 'Ultra recovered' } }] })
            } as any;
        });

        try {
            const result = await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
                prompt: 'Audit this slate',
                role: 'Risk Critic'
            });
            expect(attempts).toBe(2);
            expect(capturedTimeouts).toEqual([NVIDIA_ULTRA_TIMEOUT_MS, NVIDIA_ULTRA_TIMEOUT_MS]);
            expect(NVIDIA_ULTRA_TIMEOUT_MS).toBeGreaterThanOrEqual(60000);
            expect(NVIDIA_ULTRA_TIMEOUT_MS).toBeLessThanOrEqual(90000);
            expect(result).toBe('Ultra recovered');

            capturedTimeouts.length = 0;
            await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
                prompt: 'Audit this slate',
                timeoutMs: 15000
            });
            expect(capturedTimeouts[0]).toBe(NVIDIA_ULTRA_MIN_TIMEOUT_MS);

            capturedTimeouts.length = 0;
            await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
                prompt: 'Audit this slate',
                timeoutMs: 90000
            });
            expect(capturedTimeouts[0]).toBe(NVIDIA_ULTRA_MAX_TIMEOUT_MS);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('keeps Ultra JSON calls on the 60-90s timeout and thinking on where supported', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;
        const capturedTimeouts: number[] = [];
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"criticApproved":true}' } }]
                })
            } as any;
        });
        try {
            const result = await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
                prompt: 'Audit this slate',
                role: 'Risk Critic',
                config: { responseMimeType: 'application/json' },
                timeoutMs: 15000
            });
            expect(capturedBody.response_format).toEqual({ type: 'json_object' });
            expect(capturedBody.reasoning_effort).toBe('low');
            expect(capturedBody.chat_template_kwargs?.enable_thinking).toBe(true);
            expect(capturedTimeouts[0]).toBeGreaterThanOrEqual(NVIDIA_ULTRA_MIN_TIMEOUT_MS);
            expect(capturedTimeouts[0]).toBeLessThanOrEqual(NVIDIA_ULTRA_MAX_TIMEOUT_MS);
            expect(capturedTimeouts[0]).toBeGreaterThanOrEqual(60000);
            expect(capturedTimeouts[0]).toBeLessThanOrEqual(90000);
            expect(result).toBe('{"criticApproved":true}');
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('gives Manager Node JSON calls on Nemotron 3.5 Super the 60-90s timeout and thinking on', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;
        const capturedTimeouts: number[] = [];
        const prevFetch = globalThis.fetch;
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"criticApproved":true}' } }]
                })
            } as any;
        });
        try {
            await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Compile the final slate',
                role: 'Manager Node',
                config: { responseMimeType: 'application/json' },
                timeoutMs: 15000
            });
            expect(capturedBody.reasoning_effort).toBe('low');
            expect(capturedBody.chat_template_kwargs?.enable_thinking).toBe(true);
            expect(capturedTimeouts[0]).toBeGreaterThanOrEqual(NVIDIA_ULTRA_MIN_TIMEOUT_MS);
            expect(capturedTimeouts[0]).toBeLessThanOrEqual(NVIDIA_ULTRA_MAX_TIMEOUT_MS);
            expect(capturedTimeouts[0]).toBeGreaterThanOrEqual(60000);
            expect(capturedTimeouts[0]).toBeLessThanOrEqual(90000);
        } finally {
            timeoutSpy.mockRestore();
            globalThis.fetch = prevFetch;
        }
    });

    it('shortens the a1 lightning fallback to one 60s attempt, logs it, and does not retry', async () => {
        const adapter = new NvidiaAdapter();
        const capturedTimeouts: number[] = [];
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        let attempts = 0;
        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
        });

        try {
            await expect(adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
                prompt: 'Quant fallback prompt',
                role: 'Quant Proposer',
                agentId: 'a1'
            })).rejects.toThrow(/\[TIMEOUT\]/);
            expect(attempts).toBe(1);
            expect(NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS).toBe(60_000);
            expect(capturedTimeouts).toEqual([NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS]);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('a1 lightning fallback shortened'));
        } finally {
            warnSpy.mockRestore();
            timeoutSpy.mockRestore();
        }
    });

    it('clamps the a1 lightning fallback request timeout to 60s even when the seat passes 100s', async () => {
        const adapter = new NvidiaAdapter();
        const capturedTimeouts: number[] = [];
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        globalThis.fetch = vi.fn().mockImplementation(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ choices: [{ message: { content: '{"seat":"a1"}' } }] })
        }) as any);

        try {
            await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
                prompt: 'Quant prompt',
                role: 'Quant Proposer',
                timeoutMs: 100_000
            });
            expect(capturedTimeouts).toEqual([NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS]);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('keeps quant a1 Lightning to one attempt and logs the shortened fallback', async () => {
        const adapter = new NvidiaAdapter();
        const capturedTimeouts: number[] = [];
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        let attempts = 0;
        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
        });

        try {
            await expect(adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
                prompt: 'Quant prompt',
                role: 'Quant Proposer'
            })).rejects.toThrow(/\[TIMEOUT\]/);
            expect(attempts).toBe(1);
            expect(capturedTimeouts).toEqual([NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS]);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('shortened'));
        } finally {
            warnSpy.mockRestore();
            timeoutSpy.mockRestore();
        }
    });

    it('gives quant a1 the 240s timeout and one retry on a Super fallback target', async () => {
        const adapter = new NvidiaAdapter();
        const capturedTimeouts: number[] = [];
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        let attempts = 0;
        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            if (attempts === 1) {
                const err = new Error('Request timed out');
                err.name = 'TimeoutError';
                throw err;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ choices: [{ message: { content: '{"seat":"a1"}' } }] })
            } as any;
        });

        try {
            const result = await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Quant fallback prompt',
                role: 'Proposer',
                agentId: 'a1'
            });
            expect(result).toBe('{"seat":"a1"}');
            expect(attempts).toBe(2);
            expect(capturedTimeouts).toEqual([NVIDIA_REASONING_SEAT_TIMEOUT_MS, NVIDIA_REASONING_SEAT_TIMEOUT_MS]);
            expect(QUANT_NVIDIA_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
            expect(MARKET_NVIDIA_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('sends reasoning_effort and keeps response_format for reasoning models when responseMimeType is json', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;

        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"reasoning_output":"valid"}' } }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
            prompt: 'Output json',
            config: { responseMimeType: 'application/json' }
        });

        expect(capturedBody).not.toBeNull();
        expect(capturedBody.response_format).toEqual({ type: 'json_object' });
        expect(capturedBody.reasoning_effort).toBe('low');
        expect(capturedBody.reasoning_effort).not.toBe('none');
        expect(capturedBody.chat_template_kwargs?.enable_thinking).toBe(true);
        expect(result).toBe('{"reasoning_output":"valid"}');
    });

    it('NVIDIA_SEAT_MAX_OUTPUT_TOKENS keeps a2 Nvidia reasoning seat at the seat cap, not the provider maximum', async () => {
        expect(NVIDIA_SEAT_MAX_OUTPUT_TOKENS).toBe(16_000);
        const adapter = new NvidiaAdapter();
        const capturedBodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"a2","picks":[]}' }, finish_reason: 'stop' }]
                })
            } as any;
        });

        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            prompt: 'Propose market picks',
            role: 'Market Proposer',
            agentId: 'a2',
            config: { responseMimeType: 'application/json' }
        });
        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
            prompt: 'Propose quant picks',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { responseMimeType: 'application/json' }
        });

        expect(capturedBodies[0].max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
        expect(capturedBodies[0].max_tokens).not.toBe(131_072);
        expect(capturedBodies[1].max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
        expect(capturedBodies[1].max_tokens).not.toBe(65_536);
    });

    it('gives a2 Market Proposer on super-vl the 240s timeout, one retry, 12000+ output tokens, and thinking ON', async () => {
        const adapter = new NvidiaAdapter();
        const capturedBodies: any[] = [];
        const capturedTimeouts: number[] = [];
        const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(((ms: number) => {
            capturedTimeouts.push(ms);
            return originalTimeout(ms);
        }) as any);
        let attempts = 0;
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            attempts++;
            capturedBodies.push(JSON.parse(opts.body));
            const err = new Error('Request timed out');
            err.name = 'TimeoutError';
            throw err;
        });

        try {
            await expect(adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Propose market picks',
                role: 'Market Proposer',
                agentId: 'a2',
                config: { responseMimeType: 'application/json', maxTokens: 4096 }
            })).rejects.toThrow(/\[TIMEOUT\]/);
            expect(attempts).toBe(2);
            expect(capturedBodies[0].chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
            expect(capturedBodies[0].reasoning_effort).toBe('low');
            expect(capturedBodies[0].max_tokens).toBeGreaterThanOrEqual(12000);
            expect(capturedTimeouts).toEqual([MARKET_NVIDIA_TIMEOUT_MS, MARKET_NVIDIA_TIMEOUT_MS]);
            expect(MARKET_NVIDIA_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('lifts a low caller max_tokens to at least 12000 for an a2 Nvidia super-vl proposer seat', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"a2","picks":[]}' }, finish_reason: 'stop' }]
                })
            } as any;
        });

        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            prompt: 'Propose market picks',
            role: 'Market Proposer',
            agentId: 'a2',
            config: { responseMimeType: 'application/json', maxTokens: 1200 }
        });

        expect(capturedBody.max_tokens).toBeGreaterThanOrEqual(12000);
        expect(capturedBody.chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
    });

    it('L42: Nemotron 3.5 Super reasoning-length empty completion retries once with thinking off, then succeeds', async () => {
        const adapter = new NvidiaAdapter();
        const capturedBodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBodies.push(JSON.parse(opts.body));
            if (capturedBodies.length === 1) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    json: async () => ({
                        choices: [{ message: { content: '' }, finish_reason: 'length' }],
                        usage: {
                            completion_tokens: 4096,
                            completion_tokens_details: { reasoning_tokens: 4096 }
                        }
                    })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"summary":"ok","picks":[]}' }, finish_reason: 'stop' }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            prompt: 'Compile final slate',
            role: 'Manager Node',
            config: { responseMimeType: 'application/json', maxTokens: 4096 },
            timeoutMs: 15000
        });

        expect(result).toBe('{"summary":"ok","picks":[]}');
        expect(capturedBodies).toHaveLength(2);
        expect(capturedBodies[0].chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
        expect(capturedBodies[0].reasoning_effort).toBe('low');
        expect(capturedBodies[1].chat_template_kwargs).toEqual({ enable_thinking: false });
        expect(capturedBodies[1].reasoning_effort).toBe('none');
    });

    it('adds hidden-reasoning room to a tight scorecard cap instead of capping 800 total', async () => {
        const adapter = new NvidiaAdapter();
        let capturedBody: any = null;
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBody = JSON.parse(opts.body);
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"critic","legs":[]}' }, finish_reason: 'stop' }]
                })
            } as any;
        });

        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            prompt: 'Review proposed legs',
            role: 'Risk Critic',
            agentId: 'critic',
            config: { responseMimeType: 'application/json', maxTokens: 800, maxTokensCap: 800 }
        });

        expect(capturedBody.max_tokens).toBe(6944);
        expect(capturedBody.chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
    });

    it('logs one [seat-shape] line per attempt with provider prompt tokens and tool schema size', async () => {
        const adapter = new NvidiaAdapter();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const tools = [
            { type: 'function' as const, function: { name: 'get_matchup', parameters: { type: 'object', properties: { eventId: { type: 'string' } } } } },
            { type: 'function' as const, function: { name: 'get_market', parameters: { type: 'object', properties: { eventId: { type: 'string' } } } } }
        ];
        globalThis.fetch = vi.fn().mockImplementation(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
                choices: [{ message: { content: '{"rows":[]}' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 5734, completion_tokens: 9100, total_tokens: 14834 }
            })
        }) as any);
        try {
            await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Full-board page',
                role: 'Market Proposer',
                agentId: 'a2',
                timeoutMs: NVIDIA_REASONING_SEAT_TIMEOUT_MS,
                config: { responseMimeType: 'application/json', maxTokens: 12000, tools }
            });
            const shapeLines = warnSpy.mock.calls
                .map((args) => args.join(' '))
                .filter((line) => line.includes('[seat-shape]'));
            expect(shapeLines).toEqual([
                `[seat-shape] seat=a2 model=nvidia/nemotron-3.5-super-vl-120b-a12b promptTokens=5734 tools=2 toolSchemaChars=${JSON.stringify(tools).length} maxTokens=${NVIDIA_SEAT_MAX_OUTPUT_TOKENS} stream=false finishReason=stop completionTokens=9100 thoughtsTokenCount=0`
            ]);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('logs cap, completion tokens, and reasoning tokens in one [seat-shape] line on reasoning_exhausted', async () => {
        const adapter = new NvidiaAdapter();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        globalThis.fetch = vi.fn().mockImplementation(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
                choices: [{ message: { content: '' }, finish_reason: 'length' }],
                usage: {
                    prompt_tokens: 5734,
                    completion_tokens: 16000,
                    total_tokens: 21734,
                    completion_tokens_details: { reasoning_tokens: 16000 }
                }
            })
        }) as any);
        try {
            await expect(adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Full-board page',
                role: 'Market Proposer',
                agentId: 'a2',
                timeoutMs: NVIDIA_REASONING_SEAT_TIMEOUT_MS,
                config: { responseMimeType: 'application/json', maxTokens: 16000 }
            })).rejects.toThrow(/\[EMPTY_REASONING\]/);
            const shapeLines = warnSpy.mock.calls
                .map((args) => args.join(' '))
                .filter((line) => line.includes('[seat-shape]'));
            // Initial attempt plus the one bounded reduced-thinking retry.
            expect(shapeLines).toHaveLength(2);
            for (const line of shapeLines) {
                expect(line).toContain('maxTokens=16000');
                expect(line).toContain('finishReason=length');
                expect(line).toContain('completionTokens=16000');
                expect(line).toContain('thoughtsTokenCount=16000');
            }
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('sends the documented thinking-budget control and keeps a content floor in the request body', async () => {
        const adapter = new NvidiaAdapter();
        const capturedBodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"seat":"ok"}' }, finish_reason: 'stop' }]
                })
            } as any;
        });

        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            prompt: 'Propose market picks',
            role: 'Market Proposer',
            agentId: 'a2',
            config: { responseMimeType: 'application/json' }
        });
        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
            prompt: 'Audit this slate',
            role: 'Risk Critic',
            agentId: 'critic',
            config: { responseMimeType: 'application/json' }
        });

        // Super-VL documents only reasoning_effort (none/low/high); its request template gives
        // chat_template_kwargs precedence, so the low translation is sent explicitly.
        expect(capturedBodies[0].max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
        expect(capturedBodies[0].reasoning_effort).toBe('low');
        expect(capturedBodies[0].chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
        expect(capturedBodies[0].reasoning_budget).toBeUndefined();

        // Ultra documents numeric reasoning_budget; a quarter of the 16k cap stays free for content.
        expect(capturedBodies[1].max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
        expect(capturedBodies[1].reasoning_budget).toBe(12_000);
        expect(capturedBodies[1].reasoning_effort).toBe('low');
    });

    it('retries Super-VL once with thinking off when reasoning eats the whole budget and content is empty', async () => {
        const adapter = new NvidiaAdapter();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const capturedBodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBodies.push(JSON.parse(opts.body));
            if (capturedBodies.length === 1) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    json: async () => ({
                        choices: [{ message: { content: '' }, finish_reason: 'length' }],
                        usage: { completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 16000 } }
                    })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"summary":"ok","picks":[]}' }, finish_reason: 'stop' }]
                })
            } as any;
        });
        try {
            const result = await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Propose market picks',
                role: 'Market Proposer',
                agentId: 'a2',
                config: { responseMimeType: 'application/json' }
            });

            expect(result).toBe('{"summary":"ok","picks":[]}');
            expect(capturedBodies).toHaveLength(2);
            expect(capturedBodies[0].reasoning_effort).toBe('low');
            expect(capturedBodies[0].chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
            expect(capturedBodies[1].reasoning_effort).toBe('none');
            expect(capturedBodies[1].chat_template_kwargs).toEqual({ enable_thinking: false });
            expect(capturedBodies[1].max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);

            const thinkingLines = warnSpy.mock.calls
                .map((args) => args.join(' '))
                .filter((line) => line.includes('[nvidia-thinking]'));
            expect(thinkingLines[0]).toContain('attempt=1');
            expect(thinkingLines[0]).toContain('reasoningEffort=low');
            expect(thinkingLines[0]).toContain('reasoningBudget=12000');
            expect(thinkingLines[0]).toContain('reason=initial');
            expect(thinkingLines[1]).toContain('attempt=2');
            expect(thinkingLines[1]).toContain('reasoningEffort=none');
            expect(thinkingLines[1]).toContain('reasoningBudget=0');
            expect(thinkingLines[1]).toContain('reason=empty_reasoning_retry_thinking_off');
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('retries a numeric-budget NVIDIA seat at half budget, then a fixed small floor, before succeeding', async () => {
        const adapter = new NvidiaAdapter();
        const capturedBodies: any[] = [];
        const budgets: number[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            const body = JSON.parse(opts.body);
            capturedBodies.push(body);
            budgets.push(body.reasoning_budget);
            if (capturedBodies.length < 3) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    json: async () => ({
                        choices: [{ message: { content: '' }, finish_reason: 'length' }],
                        usage: { completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 16000 } }
                    })
                } as any;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"criticApproved":true}' }, finish_reason: 'stop' }]
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3-ultra-550b-a55b',
            prompt: 'Audit this slate',
            role: 'Risk Critic',
            agentId: 'critic',
            config: { responseMimeType: 'application/json' }
        });

        expect(result).toBe('{"criticApproved":true}');
        expect(capturedBodies).toHaveLength(3);
        expect(budgets).toEqual([12_000, 6_000, 1_024]);
        expect(capturedBodies.every((body) => body.max_tokens === NVIDIA_SEAT_MAX_OUTPUT_TOKENS)).toBe(true);
    });

    it('leaves a healthy Super-VL reply untouched with a single request', async () => {
        const adapter = new NvidiaAdapter();
        const capturedBodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"picks":["A"]}' }, finish_reason: 'stop' }],
                    usage: { completion_tokens: 2100, completion_tokens_details: { reasoning_tokens: 1024 } }
                })
            } as any;
        });

        const result = await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            prompt: 'Propose market picks',
            role: 'Market Proposer',
            agentId: 'a2',
            config: { responseMimeType: 'application/json' }
        });

        expect(result).toBe('{"picks":["A"]}');
        expect(capturedBodies).toHaveLength(1);
        expect(capturedBodies[0].max_tokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
        expect(capturedBodies[0].reasoning_effort).toBe('low');
        expect(capturedBodies[0].chat_template_kwargs).toEqual({ enable_thinking: true, low_effort: true });
    });

    it('skips the reduced-thinking retry and fails over when it cannot fit the seat deadline', async () => {
        vi.useFakeTimers();
        const adapter = new NvidiaAdapter();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const capturedBodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            capturedBodies.push(JSON.parse(opts.body));
            await new Promise((resolve) => setTimeout(resolve, 210_000));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '' }, finish_reason: 'length' }],
                    usage: { completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 16000 } }
                })
            } as any;
        });
        try {
            const call = adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                prompt: 'Propose market picks',
                role: 'Market Proposer',
                agentId: 'a2',
                timeoutMs: NVIDIA_REASONING_SEAT_TIMEOUT_MS,
                config: { responseMimeType: 'application/json' }
            });
            const expectation = expect(call).rejects.toThrow(/\[EMPTY_REASONING\]/);
            await vi.advanceTimersByTimeAsync(210_000);
            await expectation;

            expect(capturedBodies).toHaveLength(1);
            const thinkingLines = warnSpy.mock.calls
                .map((args) => args.join(' '))
                .filter((line) => line.includes('[nvidia-thinking]'));
            expect(thinkingLines.some((line) => line.includes('reason=empty_reasoning_retry_skipped_no_deadline_room'))).toBe(true);
        } finally {
            warnSpy.mockRestore();
            vi.useRealTimers();
        }
    });

    it('logs [seat-budget] when the request timeout is below the measured 240s need', async () => {
        const adapter = new NvidiaAdapter();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let attempts = 0;
        globalThis.fetch = vi.fn().mockImplementation(async () => {
            attempts++;
            const err = new Error('Request timed out');
            err.name = 'TimeoutError';
            throw err;
        });
        try {
            await expect(adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
                prompt: 'Short prompt',
                systemInstruction: 'Sys',
                role: 'Quant Proposer',
                agentId: 'a1'
            })).rejects.toThrow(/\[TIMEOUT\]/);
            expect(attempts).toBe(1);
            const lines = warnSpy.mock.calls.map((args) => args.join(' '));
            const budgetLines = lines.filter((line) => line.includes('[seat-budget]'));
            expect(budgetLines).toEqual([
                `[seat-budget] seat=a1 timeoutMs=${NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS} promptChars=15`
            ]);
        } finally {
            warnSpy.mockRestore();
        }
    });
});
