import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { executeSwarmWorkflow } from './index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { NvidiaAdapter } from '../providers/nvidia.ts';
import { GroqAdapter } from '../providers/groq.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import {
    globalTokenBudgetManager,
    globalSpecialistProfiler,
    globalNodeCapacityManager
} from '../loadBalancer.ts';
import { resetBillingPreflightCache } from '../providers/billingEligibility.ts';

const A1_MARKER = 'A1_SURVIVOR_MARKER';
const okReport = (tag: string) => JSON.stringify({
    insights: [`${tag} insight one`, `${tag} insight two`],
    anomalies: [],
    summary: `${tag} summary`,
    ui_title: `${tag} title`,
    components: [],
    picks: [{ row: 'R1', side: 'Home -2.5', market: 'spread', price: '-110', reason: `${tag} backing` }]
});

const MANAGER_OK = {
    id: 'manager',
    role: 'Manager Node',
    provider: 'rb-ok-mock',
    apiKey: 'k-manager',
    model: 'mock-manager'
};
const A1_OK = {
    id: 'a1',
    role: 'Quant Proposer',
    provider: 'rb-ok-mock',
    apiKey: 'k-a1',
    model: 'mock-a1'
};
const CRITIC_OK = {
    id: 'critic',
    role: 'Risk Critic',
    provider: 'rb-ok-mock',
    apiKey: 'k-critic',
    model: 'mock-critic'
};
const A2_NVIDIA = {
    id: 'a2',
    role: 'Market Proposer',
    provider: 'nvidia',
    apiKey: 'nvapi-test-key',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b'
};
const A1_NVIDIA = {
    id: 'a1',
    role: 'Quant Proposer',
    provider: 'nvidia',
    apiKey: 'nvapi-test-key',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b'
};

const successResponse = (content: string): any => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
    text: async () => content
});

function runWorkflow(agents: any[], signal: AbortSignal) {
    return executeSwarmWorkflow({
        task: 'Retry budget regression: evaluate the matchup',
        data: 'short payload for a single chunk',
        forceFullSwarm: true,
        bypassCache: true,
        signal,
        settings: {
            appId: 'retry-budget-test',
            disableFallback: true,
            agents,
            optimizationSettings: { enabled: false }
        }
    } as any);
}

function budgetSignal(remainingMs = 200_000): AbortSignal {
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'deadlineAt', {
        value: Date.now() + remainingMs,
        configurable: true
    });
    return controller.signal;
}

function mockNvidiaTimeouts() {
    const actualCalls: string[] = [];
    globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
        const body = JSON.parse(String(opts?.body || '{}'));
        const userText = JSON.stringify(body.messages || []);
        if (userText.includes('Reply with the single word ok.')) {
            return successResponse('ok');
        }
        const roleChat = userText.match(/Quant Proposer|Market Proposer|Market|Quant/i)?.[0] || 'unknown';
        actualCalls.push(roleChat);
        const err = new Error('Request timed out');
        err.name = 'TimeoutError';
        throw err;
    }) as any;
    return actualCalls;
}

describe('retry run-budget guard integration', () => {
    let calls: Array<{ role: string; agentId: string; prompt: string; system: string }>;

    beforeEach(() => {
        globalTokenBudgetManager.reset();
        globalSpecialistProfiler.reset();
        globalNodeCapacityManager.reset();
        globalProviderLimiter.reset();
        resetBillingPreflightCache();
        calls = [];
        ProviderRegistry.register({
            providerName: 'rb-ok-mock' as any,
            async call(options: any) {
                calls.push({
                    role: String(options.role || ''),
                    agentId: String(options.agentId || ''),
                    prompt: String(options.prompt || ''),
                    system: String(options.systemInstruction || '')
                });
                const tag = options.agentId === 'a1' || options.role === 'Quant Proposer'
                    ? A1_MARKER
                    : String(options.role || 'ok');
                return okReport(tag);
            }
        } as any);
        ProviderRegistry.register(new NvidiaAdapter());
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        ProviderRegistry.register(new GroqAdapter());
        globalProviderLimiter.reset();
        resetBillingPreflightCache();
    });

    it('leaves a1 output usable for the critic and manager when the a2 retry is skipped for budget', async () => {
        mockNvidiaTimeouts();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let caught: unknown;
        let result: any;
        try {
            result = await runWorkflow([MANAGER_OK, A1_OK, A2_NVIDIA, CRITIC_OK], budgetSignal());
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeUndefined();
        expect(result?.degraded).toContain('a2');
        const skipLine = warnSpy.mock.calls
            .map((args) => args.join(' '))
            .find((line) => line.includes('retry skipped'));
        expect(skipLine).toBeDefined();
        expect(skipLine).toContain('seat=a2');
        expect(skipLine).toContain('remainingMs=');
        expect(skipLine).toContain('neededMs=456000');
        expect(skipLine).toContain('estimatedAttemptMs=336000');
        expect(skipLine).toContain('thinkingRate=64');
        expect(skipLine).toContain('thinkingTokens=21504');
        expect(skipLine).toMatch(/runId=wf-/);

        expect(JSON.stringify(result)).toContain(A1_MARKER);
        const managerCall = calls.find((c) => /manager/i.test(`${c.role} ${c.agentId}`));
        expect(managerCall).toBeDefined();
        expect(`${managerCall!.system}\n${managerCall!.prompt}`).toContain(A1_MARKER);
        const criticCall = calls.find((c) => /critic/i.test(`${c.role} ${c.agentId}`));
        expect(criticCall).toBeDefined();
        expect(`${criticCall!.system}\n${criticCall!.prompt}`).toContain(A1_MARKER);
    });

    it('ends quickly with the normal all-analysts-failed error when every analyst retry is skipped for budget', async () => {
        const actualCalls = mockNvidiaTimeouts();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const startedAt = Date.now();
        let caught: any;
        try {
            await runWorkflow([MANAGER_OK, A1_NVIDIA, A2_NVIDIA, CRITIC_OK], budgetSignal());
        } catch (err) {
            caught = err;
        }
        const elapsedMs = Date.now() - startedAt;
        expect(String(caught?.message || caught)).toMatch(/All analysts failed/);
        expect(elapsedMs).toBeLessThan(5_000);
        expect(actualCalls.length).toBeGreaterThanOrEqual(1);
        expect(actualCalls.length).toBeLessThanOrEqual(2);

        const skipLines = warnSpy.mock.calls
            .map((args) => args.join(' '))
            .filter((line) => line.includes('retry skipped'));
        expect(skipLines.some((line) => line.includes('seat=a1'))).toBe(true);
        expect(skipLines.some((line) => line.includes('seat=a2'))).toBe(true);
        expect(calls.some((c) => /manager/i.test(`${c.role} ${c.agentId}`))).toBe(false);
        expect(calls.some((c) => /critic/i.test(`${c.role} ${c.agentId}`))).toBe(false);
    });
});
