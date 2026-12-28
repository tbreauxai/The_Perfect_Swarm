import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GeminiAdapter, GEMINI_STREAM_FIRST_CHUNK_TIMEOUT_MS, buildGeminiRequestConfig } from './gemini.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from './registry.ts';
import { NvidiaAdapter } from './nvidia.ts';
import { globalProviderLimiter } from './limiter.ts';

describe('GeminiAdapter', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('passes responseMimeType: application/json in config when requested', async () => {
        const generateContentMock = vi.fn().mockResolvedValue({
            text: '{"result":"ok"}',
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
        });

        const mockClient: any = {
            models: { generateContent: generateContentMock }
        };

        const adapter = new GeminiAdapter();
        const result = await adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: 'fake-key',
            aiClient: mockClient,
            config: { responseMimeType: 'application/json' }
        });

        expect(generateContentMock).toHaveBeenCalledTimes(1);
        expect(generateContentMock.mock.calls[0]?.[0].config.responseMimeType).toBe('application/json');
        expect(result).toBe('{"result":"ok"}');
    });

    it('does not pass OpenRouter reasoning settings to Gemini', async () => {
        const generateContentMock = vi.fn().mockResolvedValue({
            text: '{"result":"ok"}',
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
        });
        const adapter = new GeminiAdapter();

        await adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: 'fake-key',
            aiClient: { models: { generateContent: generateContentMock } } as any,
            config: { reasoning: { enabled: false, exclude: true } }
        });

        expect(generateContentMock.mock.calls[0]?.[0].config.reasoning).toBeUndefined();
    });

    it('L85: forwards responseJsonSchema in JSON mode without tools', async () => {
        const generateContentMock = vi.fn().mockResolvedValue({
            text: '{"result":"ok"}',
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
        });
        const adapter = new GeminiAdapter();
        const schema = { type: 'object', required: ['picks'] };
        await adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: 'fake-key',
            aiClient: { models: { generateContent: generateContentMock } } as any,
            config: {
                responseMimeType: 'application/json',
                responseJsonSchema: schema
            }
        });
        expect(generateContentMock.mock.calls[0]?.[0].config.responseJsonSchema).toEqual(schema);
        expect(generateContentMock.mock.calls[0]?.[0].config.responseMimeType).toBe('application/json');

        await adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: 'fake-key',
            aiClient: { models: { generateContent: generateContentMock } } as any,
            config: {
                responseMimeType: 'application/json',
                responseJsonSchema: schema,
                tools: [{ type: 'function', function: { name: 'get_matchup', parameters: { type: 'object', properties: {} } } }]
            }
        });
        expect(generateContentMock.mock.calls[1]?.[0].config.responseJsonSchema).toBeUndefined();
    });

    it('keeps JSON mode but omits responseJsonSchema for proposer analyst calls', () => {
        const schema = { type: 'object', properties: { win_probability: { type: 'number' } } };
        const analyst = buildGeminiRequestConfig('gemini-3.5-flash-lite', {
            modelName: 'gemini-3.5-flash-lite',
            prompt: 'Propose picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { responseMimeType: 'application/json', responseJsonSchema: schema }
        });
        expect(analyst.responseMimeType).toBe('application/json');
        expect(analyst.responseJsonSchema).toBeUndefined();

        const manager = buildGeminiRequestConfig('gemini-3.5-flash-lite', {
            modelName: 'gemini-3.5-flash-lite',
            prompt: 'Compile decision',
            apiKey: 'fake-key',
            role: 'Manager Node',
            agentId: 'manager',
            config: { responseMimeType: 'application/json', responseJsonSchema: schema }
        });
        expect(manager.responseJsonSchema).toEqual(schema);
    });

    it('turns Gemini thoughts on for seat calls and off for probe calls', () => {
        const seat = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { maxTokens: 800 }
        });
        expect(seat.thinkingConfig?.thinkingLevel).toBe('MEDIUM');
        expect(seat.thinkingConfig?.includeThoughts).toBe(true);

        const probe = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Reply ok',
            apiKey: 'fake-key',
            role: 'catalog-probe',
            config: { maxTokens: 8 }
        });
        expect(probe.thinkingConfig?.includeThoughts).toBe(false);
    });

    it('retries without responseMimeType if model throws 400/INVALID_ARGUMENT on format', async () => {
        let callCount = 0;
        const capturedConfigs: any[] = [];

        const generateContentMock = vi.fn().mockImplementation(async (params: any) => {
            callCount++;
            capturedConfigs.push({ ...params.config });
            if (callCount === 1) {
                const err: any = new Error('INVALID_ARGUMENT: responseMimeType not supported for this model');
                err.status = 400;
                throw err;
            }
            return {
                text: '{"fallback":"repaired_gemini"}',
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
            };
        });

        const mockClient: any = {
            models: { generateContent: generateContentMock }
        };

        const adapter = new GeminiAdapter();
        const result = await adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: 'fake-key',
            aiClient: mockClient,
            config: { responseMimeType: 'application/json' }
        });

        expect(callCount).toBe(2);
        expect(capturedConfigs[0].responseMimeType).toBe('application/json');
        expect(capturedConfigs[1].responseMimeType).toBeUndefined();
        expect(result).toBe('{"fallback":"repaired_gemini"}');
    });

    it('classifies a truncated Gemini response as max_tokens, not a format 400', async () => {
        let callCount = 0;
        const generateContentMock = vi.fn().mockImplementation(async () => {
            callCount++;
            const err: any = new Error('400 Gemini response truncated at MAX_TOKENS: incomplete JSON');
            err.status = 400;
            throw err;
        });
        const adapter = new GeminiAdapter();
        let caught: any;
        try {
            await adapter.call({
                modelName: 'gemini-2.5-flash',
                prompt: 'Test prompt',
                apiKey: 'fake-key',
                aiClient: { models: { generateContent: generateContentMock } } as any,
                config: { responseMimeType: 'application/json' }
            });
        } catch (err) {
            caught = err;
        }
        expect(callCount).toBe(1);
        expect(caught?.reason).toBe('max_tokens');
        expect(caught?.parseFailed).toBe(true);
        expect(caught?.truncatedJson).toBe(true);
        expect(caught?.formatRejection).toBe(false);
    });

    it('throws error when client cannot be initialized', async () => {
        const adapter = new GeminiAdapter();
        await expect(adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: ''
        })).rejects.toThrow('Gemini API client could not be initialized.');
    });

    it('formats 429 quota error with [RATE_LIMIT_429]', async () => {
        const generateContentMock = vi.fn().mockRejectedValue({
            status: 429,
            message: 'RESOURCE_EXHAUSTED: quota exceeded'
        });

        const mockClient: any = {
            models: { generateContent: generateContentMock }
        };

        const adapter = new GeminiAdapter();
        await expect(adapter.call({
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            apiKey: 'fake-key',
            aiClient: mockClient
        })).rejects.toThrow(/\[RATE_LIMIT_429\] Gemini quota\/rate limit exceeded/);
    });

    it('adds the reserve and margin to a low caller maxOutputTokens for a Gemini 3.8 Flash proposer seat and clamps to the model max', () => {
        const low = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose quant picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { maxTokens: 64 }
        });
        expect(low.maxOutputTokens).toBe(16_384);
        expect(low.maxOutputTokens).toBeLessThanOrEqual(65536);

        const huge = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose quant picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { maxTokens: 200_000 }
        });
        expect(huge.maxOutputTokens).toBe(65_536);
    });

    it('computed wire cap is sent as maxOutputTokens for a Gemini seat, not the provider maximum', () => {
        const cfg = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose quant picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { maxTokens: 64, responseMimeType: 'application/json' }
        });
        expect(cfg.maxOutputTokens).toBe(16_384);
        expect(cfg.maxOutputTokens).not.toBe(65_536);
    });

    it('gives a Gemini 3.8 Flash proposer seat one 120s attempt with the computed output cap (no timeout retry pair)', async () => {
        const generateContentMock = vi.fn().mockRejectedValue(new Error('[TIMEOUT] Gemini request timed out after 120000ms.'));
        const adapter = new GeminiAdapter();
        await expect(adapter.call({
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose quant picks',
            role: 'Quant Proposer',
            agentId: 'a1',
            apiKey: 'fake-key',
            aiClient: { models: { generateContent: generateContentMock } } as any,
            timeoutMs: 120_000,
            config: { maxTokens: 64, responseMimeType: 'application/json' }
        })).rejects.toThrow(/\[TIMEOUT\]/);
        expect(generateContentMock).toHaveBeenCalledTimes(1);
        expect(generateContentMock.mock.calls[0]?.[0].config.maxOutputTokens).toBe(16_384);
    });

    it('L42: retries a timeout once and succeeds if the second attempt completes', async () => {
        const generateContentMock = vi.fn()
            .mockRejectedValueOnce(new Error('[TIMEOUT] Gemini request timed out after 12000ms.'))
            .mockResolvedValueOnce({
                text: '{"result":"recovered"}',
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 }
            });
        const adapter = new GeminiAdapter();
        const result = await adapter.call({
            modelName: 'gemini-4-hydrogen',
            prompt: 'Propose slate picks',
            apiKey: 'fake-key',
            aiClient: { models: { generateContent: generateContentMock } } as any,
            timeoutMs: 15000
        });
        expect(generateContentMock).toHaveBeenCalledTimes(2);
        expect(result).toBe('{"result":"recovered"}');
    });

    it('L42: marks a Gemini timeout as retried after the single retry also times out', async () => {
        const generateContentMock = vi.fn()
            .mockRejectedValue(new Error('[TIMEOUT] Gemini request timed out after 15000ms.'));
        const adapter = new GeminiAdapter();
        let caught: any;
        try {
            await adapter.call({
                modelName: 'gemini-4-hydrogen',
                prompt: 'Propose slate picks',
                apiKey: 'fake-key',
                aiClient: { models: { generateContent: generateContentMock } } as any,
                timeoutMs: 15000
            });
        } catch (err) {
            caught = err;
        }
        expect(generateContentMock).toHaveBeenCalledTimes(2);
        expect(String(caught?.message || '')).toContain('[TIMEOUT]');
        expect(caught?.retryAttempted).toBe(true);
        expect(caught?.reason).toBe('timeout');
    });

    it('429 quota error with responseMimeType text parks Gemini without a format-downgrade retry and fails over', async () => {
        globalProviderLimiter.reset();
        vi.restoreAllMocks();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const generateContent = vi.fn().mockRejectedValue(Object.assign(
            new Error('RESOURCE_EXHAUSTED: quota exceeded for responseMimeType application/json'),
            { status: 429 }
        ));
        const mockClient: any = { models: { generateContent } };
        const realGemini = new GeminiAdapter();
        let nvidiaCalls = 0;
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() { return { ok: true, status: 200 }; },
            call: (opts) => realGemini.call({ ...opts, aiClient: mockClient })
        });
        ProviderRegistry.register({
            providerName: 'nvidia',
            async preflightBilling() { return { ok: true, status: 200 }; },
            async call() {
                nvidiaCalls += 1;
                return JSON.stringify({ insights: ['Recovered on NVIDIA'], anomalies: [], summary: 'NVIDIA fallback served.', picks: [] });
            }
        });
        try {
            const context = new SwarmContext();
            const agent = new Agent(
                'Quant Proposer',
                'gemini-3.8-flash',
                'gemini',
                'gemini-key',
                undefined,
                [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }]
            );
            agent.id = 'a1';
            const startedAt = Date.now();
            const result: any = await agent.run('Propose picks', context, {
                responseMimeType: 'application/json',
                bypassCache: true
            });

            expect(Date.now() - startedAt).toBeLessThan(2000);
            expect(result.summary).toBe('NVIDIA fallback served.');
            expect(generateContent).toHaveBeenCalledTimes(1);
            expect(nvidiaCalls).toBe(1);
            expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.8-flash')).toContain('rate_limited');
            expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.5-flash-lite')).toBeNull();
            const warnLines = warnSpy.mock.calls.map((args) => args.join(' '));
            expect(warnLines.some((line) =>
                line.includes('[seat-park]') &&
                line.includes('provider=gemini') &&
                line.includes('scope=model') &&
                line.includes('reason=rate_limited')
            )).toBe(true);
        } finally {
            warnSpy.mockRestore();
            ProviderRegistry.register(new GeminiAdapter());
            ProviderRegistry.register(new NvidiaAdapter());
            globalProviderLimiter.reset();
        }
    });

    it('logs finishReason and thoughtsTokenCount for success and MAX_TOKENS attempts', async () => {
        vi.restoreAllMocks();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const okGenerate = vi.fn().mockResolvedValue({
                text: '{"ok":true}',
                candidates: [{ finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 200, thoughtsTokenCount: 8873 }
            });
            const adapter = new GeminiAdapter();
            await adapter.call({
                modelName: 'gemini-3.8-flash',
                prompt: 'Propose picks',
                apiKey: 'fake-key',
                aiClient: { models: { generateContent: okGenerate } } as any,
                config: { responseMimeType: 'application/json' }
            });
            let shapeLines = warnSpy.mock.calls
                .map((args) => args.join(' '))
                .filter((line) => line.includes('[seat-shape]'));
            expect(shapeLines.at(-1)).toContain('promptTokens=100');
            expect(shapeLines.at(-1)).toContain('finishReason=STOP completionTokens=200 thoughtsTokenCount=8873');

            const maxGenerate = vi.fn().mockResolvedValue({
                text: '',
                candidates: [{ finishReason: 'MAX_TOKENS' }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0, thoughtsTokenCount: 12000 }
            });
            await expect(adapter.call({
                modelName: 'gemini-3.8-flash',
                prompt: 'Propose picks',
                apiKey: 'fake-key',
                aiClient: { models: { generateContent: maxGenerate } } as any,
                config: { responseMimeType: 'application/json' }
            })).rejects.toThrow(/\[EMPTY_REASONING\]/);
            shapeLines = warnSpy.mock.calls
                .map((args) => args.join(' '))
                .filter((line) => line.includes('[seat-shape]'));
            expect(shapeLines.at(-1)).toContain('finishReason=MAX_TOKENS completionTokens=0 thoughtsTokenCount=12000');
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('aborts an in-flight Gemini call and fails over at once when another 429 parks Gemini', async () => {
        globalProviderLimiter.reset();
        vi.restoreAllMocks();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const generateContent = vi.fn().mockImplementation((params: any) => {
            return new Promise((_, reject) => {
                const signal = params?.config?.abortSignal as AbortSignal | undefined;
                if (!signal) return;
                const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
            });
        });
        const mockClient: any = { models: { generateContent } };
        const realGemini = new GeminiAdapter();
        let nvidiaCalls = 0;
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() { return { ok: true, status: 200 }; },
            call: (opts) => realGemini.call({ ...opts, aiClient: mockClient })
        });
        ProviderRegistry.register({
            providerName: 'nvidia',
            async preflightBilling() { return { ok: true, status: 200 }; },
            async call() {
                nvidiaCalls += 1;
                return JSON.stringify({ insights: ['Recovered on NVIDIA'], anomalies: [], summary: 'NVIDIA fallback served.', picks: [] });
            }
        });
        try {
            const context = new SwarmContext();
            const agent = new Agent(
                'Quant Proposer',
                'gemini-3.8-flash',
                'gemini',
                'gemini-key',
                undefined,
                [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }]
            );
            agent.id = 'a1';
            const startedAt = Date.now();
            // The call timeout is the 88s offline Gemini deadline; the park must abort it far sooner.
            const runPromise = agent.run('Propose picks', context, {
                responseMimeType: 'application/json',
                bypassCache: true,
                timeoutMs: 88_000
            });
            await vi.waitFor(() => expect(generateContent).toHaveBeenCalledTimes(1));
            const parkedAt = Date.now();
            globalProviderLimiter.markProviderUnavailableForRun(
                'gemini',
                'rate_limited (provider=gemini) - route cooled for run after HTTP 429'
            );
            const result: any = await runPromise;
            expect(Date.now() - parkedAt).toBeLessThan(2000);
            expect(Date.now() - startedAt).toBeLessThan(2000);
            expect(result.summary).toBe('NVIDIA fallback served.');
            expect(generateContent).toHaveBeenCalledTimes(1);
            expect(nvidiaCalls).toBe(1);
        } finally {
            warnSpy.mockRestore();
            ProviderRegistry.register(new GeminiAdapter());
            ProviderRegistry.register(new NvidiaAdapter());
            globalProviderLimiter.reset();
        }
    });

    it.each([
        [401, 'API key not valid. Please pass a valid API key.', 'auth_failure'],
        [402, 'Payment Required: billing not enabled for this project', 'billing_failure'],
        [404, 'NOT_FOUND: models/gemini-3.8-flash is not found for API version v1beta', 'model marked dead'],
        [400, 'RESOURCE_EXHAUSTED: quota exceeded for this project', 'rate_limited']
    ])('Gemini HTTP %i parks at once and fails over in under 2 seconds', async (status, message, expectedReason) => {
        globalProviderLimiter.reset();
        vi.restoreAllMocks();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const generateContent = vi.fn().mockRejectedValue(Object.assign(new Error(message), { status }));
        const mockClient: any = { models: { generateContent } };
        const realGemini = new GeminiAdapter();
        let nvidiaCalls = 0;
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() { return { ok: true, status: 200 }; },
            call: (opts) => realGemini.call({ ...opts, aiClient: mockClient })
        });
        ProviderRegistry.register({
            providerName: 'nvidia',
            async preflightBilling() { return { ok: true, status: 200 }; },
            async call() {
                nvidiaCalls += 1;
                return JSON.stringify({ insights: ['Recovered on NVIDIA'], anomalies: [], summary: 'NVIDIA fallback served.', picks: [] });
            }
        });
        try {
            const context = new SwarmContext();
            const agent = new Agent(
                'Quant Proposer',
                'gemini-3.8-flash',
                'gemini',
                'gemini-key',
                undefined,
                [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }]
            );
            agent.id = 'a1';
            const startedAt = Date.now();
            const result: any = await agent.run('Propose picks', context, {
                responseMimeType: 'application/json',
                bypassCache: true,
                timeoutMs: 88_000
            });
            expect(Date.now() - startedAt).toBeLessThan(2000);
            expect(result.summary).toBe('NVIDIA fallback served.');
            expect(generateContent).toHaveBeenCalledTimes(1);
            expect(nvidiaCalls).toBe(1);
            expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.8-flash')).toContain(expectedReason);
        } finally {
            warnSpy.mockRestore();
            ProviderRegistry.register(new GeminiAdapter());
            ProviderRegistry.register(new NvidiaAdapter());
            globalProviderLimiter.reset();
        }
    });

    it('uses LOW thinking for the Gemini 3.8 Flash billing preflight probe', () => {
        const cfg = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Reply with the single word ok.',
            apiKey: 'fake-key',
            role: 'billing-preflight',
            config: { maxTokens: 8, responseMimeType: 'text/plain', reasoning_effort: 'low' }
        } as any);
        expect(cfg.maxOutputTokens).toBe(256);
        expect(cfg.thinkingConfig?.thinkingLevel).toBe('LOW');
    });

    it('parks a stalled Gemini stream at 120s with a no-retry first-chunk timeout', async () => {
        expect(GEMINI_STREAM_FIRST_CHUNK_TIMEOUT_MS).toBe(120_000);
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            let streamCalls = 0;
            const aiClient = {
                models: {
                    generateContentStream: vi.fn(async () => {
                        streamCalls += 1;
                        return (async function* () {
                            await new Promise((resolve) => setTimeout(resolve, 130_000));
                            yield { text: '{"summary":"late"}', candidates: [{ content: { parts: [{ text: '{"summary":"late"}' }] }, finishReason: 'STOP' }] };
                        })();
                    })
                }
            };
            const resultPromise = new GeminiAdapter().call({
                modelName: 'gemini-3.8-flash',
                prompt: 'Propose quant picks',
                role: 'Quant Proposer',
                agentId: 'a1',
                apiKey: 'fake-key',
                aiClient: aiClient as any,
                timeoutMs: 120_000,
                config: { responseMimeType: 'application/json', thinkingLevel: 'high', bypassCache: true }
            });
            const expectation = expect(resultPromise).rejects.toMatchObject({
                streamNoRetryTimeout: true,
                message: expect.stringMatching(/first chunk timed out after 120000ms/i)
            });
            await vi.advanceTimersByTimeAsync(120_000);
            await expectation;
            expect(streamCalls).toBe(1);
        } finally {
            warnSpy.mockRestore();
            vi.useRealTimers();
        }
    });

    it('bounds the Gemini first-chunk timeout by a shorter seat window', async () => {
        vi.useFakeTimers();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const aiClient = {
                models: {
                    generateContentStream: vi.fn(async () => (async function* () {
                        await new Promise(() => {});
                    })())
                }
            };
            const resultPromise = new GeminiAdapter().call({
                modelName: 'gemini-3.8-flash',
                prompt: 'Propose quant picks',
                role: 'Quant Proposer',
                agentId: 'a1',
                apiKey: 'fake-key',
                aiClient: aiClient as any,
                timeoutMs: 12_000,
                config: { responseMimeType: 'application/json', thinkingLevel: 'high', bypassCache: true }
            });
            const expectation = expect(resultPromise).rejects.toThrow(/first chunk timed out after 12000ms/i);
            await vi.advanceTimersByTimeAsync(12_000);
            await expectation;
        } finally {
            warnSpy.mockRestore();
            vi.useRealTimers();
        }
    });
});
