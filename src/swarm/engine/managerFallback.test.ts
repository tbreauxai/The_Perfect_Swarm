import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { globalTokenBudgetManager } from '../loadBalancer.ts';
import { NvidiaAdapter } from '../providers/nvidia.ts';
import { GeminiAdapter } from '../providers/gemini.ts';
import { GroqAdapter } from '../providers/groq.ts';
import { CloudflareAdapter } from '../providers/cloudflare.ts';
import { MistralAdapter } from '../providers/mistral.ts';
import { MANAGER_1M_NVIDIA_MODEL } from './seatIndependence.ts';

const lbStub: any = {
    calculateScore: () => 0,
    executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn()
};

const jsonOk = JSON.stringify({ summary: 'ok', picks: [], criticApproved: true });

describe('stability audit: manager fallback trim safety', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '1');
    });

    afterEach(() => {
        ProviderRegistry.register(new NvidiaAdapter());
        ProviderRegistry.register(new GeminiAdapter());
        ProviderRegistry.register(new GroqAdapter());
        ProviderRegistry.register(new CloudflareAdapter());
        ProviderRegistry.register(new MistralAdapter());
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
        vi.unstubAllEnvs();
    });

    it('refuses fallback when trimming would lose Tool evidence or Analyst Reports', async () => {
        let nvidiaCalls = 0;
        let cloudflareCalls = 0;
        let groqCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call() {
                nvidiaCalls++;
                throw new Error('NVIDIA API Error (503): overloaded');
            }
        } as any);
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async call() {
                cloudflareCalls++;
                return jsonOk;
            }
        } as any);
        ProviderRegistry.register({
            providerName: 'groq',
            async call() {
                groqCalls++;
                return jsonOk;
            }
        } as any);

        const agent = new Agent(
            'Manager Node',
            MANAGER_1M_NVIDIA_MODEL,
            'nvidia',
            'nvapi-test',
            undefined,
            [
                { provider: 'cloudflare' as any, modelName: 'cf-manager-model', apiKey: 'cf-test' },
                { provider: 'groq' as any, modelName: 'openai/gpt-oss-20b', apiKey: 'groq-test' }
            ],
            lbStub,
            'manager'
        );
        agent.preserveFallbackOrder = true;
        const context = new SwarmContext();
        const prompt = `Task:\n<user_task>\nCompile slate\n</user_task>\n\nTool evidence:\n${'evidence '.repeat(6000)}`;
        expect(prompt.length).toBeGreaterThan(48000);

        await expect(
            agent.run(prompt, context, {
                responseMimeType: 'application/json',
                bypassCache: true,
                groqMode: 'chat'
            })
        ).rejects.toThrow(/manager_fallback_evidence_loss|Refused manager fallback/);

        expect(nvidiaCalls).toBeGreaterThanOrEqual(1);
        expect(cloudflareCalls).toBe(0);
        expect(groqCalls).toBe(0);
        expect(context.events.some((e) => e.action === 'Manager Fallback Refused')).toBe(true);
        expect(
            context.events.some(
                (e) => e.action === 'Provider Skipped' && (e as any).failover?.reason === 'manager_fallback_evidence_loss'
            )
        ).toBe(true);
    });

    it('allows a safe non-evidence trim on a smaller fallback and records the trim event', async () => {
        let cloudflarePrompt = '';
        let cloudflareCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call() {
                throw new Error('NVIDIA API Error (503): overloaded');
            }
        } as any);
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async call(opts: any) {
                cloudflareCalls++;
                cloudflarePrompt = opts.prompt;
                return jsonOk;
            }
        } as any);

        const agent = new Agent(
            'Manager Node',
            MANAGER_1M_NVIDIA_MODEL,
            'nvidia',
            'nvapi-test',
            undefined,
            [{ provider: 'cloudflare' as any, modelName: 'cf-manager-model', apiKey: 'cf-test' }],
            lbStub,
            'manager'
        );
        agent.preserveFallbackOrder = true;
        const context = new SwarmContext();
        const prompt = `Task:\n<user_task>\nCompile slate\n</user_task>\n\n${'filler '.repeat(9000)}`;
        expect(prompt.length).toBeGreaterThan(48000);

        const result: any = await agent.run(prompt, context, {
            responseMimeType: 'application/json',
            bypassCache: true,
            groqMode: 'chat'
        });

        expect(result.summary).toBe('ok');
        expect(cloudflareCalls).toBe(1);
        expect(cloudflarePrompt.length).toBeLessThanOrEqual(48000);
        expect(context.events.some((e) => e.action === 'Manager Prompt Trimmed for Fallback')).toBe(true);
    });

    it('trims a non-evidence manager prompt to fit Groq instead of switching provider', async () => {
        let groqCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call() {
                throw new Error('NVIDIA API Error (503): overloaded');
            }
        } as any);
        ProviderRegistry.register({
            providerName: 'groq',
            async call() {
                groqCalls++;
                return jsonOk;
            }
        } as any);

        const makeAgent = () => {
            const agent = new Agent(
                'Manager Node',
                MANAGER_1M_NVIDIA_MODEL,
                'nvidia',
                'nvapi-test',
                undefined,
                [{ provider: 'groq' as any, modelName: 'openai/gpt-oss-20b', apiKey: 'groq-test' }],
                lbStub,
                'manager'
            );
            agent.preserveFallbackOrder = true;
            return agent;
        };

        const longContext = new SwarmContext();
        const longResult: any = await makeAgent().run(
            `Task:\n<user_task>\nCompile slate\n</user_task>\n\n${'long_prompt '.repeat(2500)}`,
            longContext,
            { responseMimeType: 'application/json', bypassCache: true, groqMode: 'chat' }
        );
        expect(longResult.summary).toBe('ok');
        expect(groqCalls).toBe(1);
        expect(
            longContext.events.some(
                (e) => e.action === 'Manager Prompt Trimmed for Fallback' && (e as any).output?.fit?.strategy === 'trimmed'
            )
        ).toBe(true);
        expect(
            longContext.events.some(
                (e) => e.action === 'Provider Skipped' && (e as any).failover?.reason === 'groq_short_prompt_only'
            )
        ).toBe(false);

        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
        const shortContext = new SwarmContext();
        const result: any = await makeAgent().run('Task:\n<user_task>\nCompile short slate\n</user_task>', shortContext, {
            responseMimeType: 'application/json',
            bypassCache: true,
            groqMode: 'chat'
        });
        expect(result.summary).toBe('ok');
        expect(groqCalls).toBe(2);
    });
});
