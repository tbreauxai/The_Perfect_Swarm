import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GeminiAdapter, buildGeminiRequestConfig } from './gemini.ts';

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

    it('L85: does not pass responseJsonSchema to Gemini config', async () => {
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
            config: {
                responseMimeType: 'application/json',
                responseJsonSchema: { type: 'object', required: ['picks'] }
            }
        });
        expect(generateContentMock.mock.calls[0]?.[0].config.responseJsonSchema).toBeUndefined();
        expect(generateContentMock.mock.calls[0]?.[0].config.responseMimeType).toBe('application/json');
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

    it('lifts a low caller maxOutputTokens to at least 12000 for a Gemini 3.8 Flash proposer seat and clamps to the model max', () => {
        const low = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose quant picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { maxTokens: 64 }
        });
        expect(low.maxOutputTokens).toBeGreaterThanOrEqual(12000);
        expect(low.maxOutputTokens).toBeLessThanOrEqual(65536);

        const huge = buildGeminiRequestConfig('gemini-3.8-flash', {
            modelName: 'gemini-3.8-flash',
            prompt: 'Propose quant picks',
            apiKey: 'fake-key',
            role: 'Quant Proposer',
            agentId: 'a1',
            config: { maxTokens: 200_000 }
        });
        expect(huge.maxOutputTokens).toBe(65536);
    });

    it('gives a Gemini 3.8 Flash proposer seat one 120s attempt with at least 12000 output tokens (no timeout retry pair)', async () => {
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
        expect(generateContentMock.mock.calls[0]?.[0].config.maxOutputTokens).toBeGreaterThanOrEqual(12_000);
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
});
