import { describe, it, expect, vi } from 'vitest';
import { runDeepAnalysisVerification } from './verificationPipeline.ts';
import { createRunMemoryBudget } from './memoryGrounding.ts';
import { SwarmContext } from '../context.ts';
import { AnalysisLifecycle } from '../lifecycle.ts';

describe('S3d shared run budget at deep verification', () => {
    const SLATE = 'event_id=nfl-1 | sport=nfl | KC @ BUF | options: R1 KC -2.5 (-110)';

    function createMocks() {
        const manager: any = {
            role: 'Manager',
            provider: 'openrouter',
            modelName: 'mock-m',
            setSystemInstruction: vi.fn(),
            run: vi.fn(async () => JSON.stringify({ summary: 'Verified test.', picks: [], components: [] }))
        };
        const critic: any = {
            role: 'Verification Critic',
            provider: 'groq',
            modelName: 'mock-c',
            setSystemInstruction: vi.fn(),
            getFallbacks: () => [],
            run: vi.fn(async () => JSON.stringify({ pass: true, feedback: 'ok' }))
        };
        return { manager, critic };
    }

    function spyHistoricalBaselines(captured: string[]) {
        const original = AnalysisLifecycle.prototype.executeAndVerify;
        return vi.spyOn(AnalysisLifecycle.prototype, 'executeAndVerify').mockImplementation(function (
            this: AnalysisLifecycle,
            rawData: any,
            ...rest: any[]
        ) {
            captured.push(String(rawData?.historicalBaselines || ''));
            return original.call(this, rawData, ...rest);
        } as typeof original);
    }

    it('returns the no-lessons shape, reason, and one log line when the run budget is spent', async () => {
        const captured: string[] = [];
        const { manager, critic } = createMocks();
        const runBudget = createRunMemoryBudget({ lessonLimit: 2 });
        runBudget.usedLessons = 2;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const lifecycleSpy = spyHistoricalBaselines(captured);

        try {
            const result = await runDeepAnalysisVerification({
                task: 'Verify slate',
                rawInput: SLATE,
                effectiveDynamicPrompt: 'Compile',
                effectiveCompiledReports: 'Reports',
                effectiveHistoricalContext: 'Retrieved 1 lessons: NEVER_FORWARD_THIS_LESSON',
                managerAgent: manager,
                analysts: [],
                dedicatedCriticAgent: critic,
                context: new SwarmContext(),
                runBudget,
                memoryCaller: 'deep_verification'
            });

            expect(captured.join('\n')).not.toContain('NEVER_FORWARD_THIS_LESSON');
            expect(captured.every((text) => text === '')).toBe(true);
            expect(result.reason).toBe('lesson_limit_reached');
            expect(result.memoryBudget?.runBudget).toBe(runBudget);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(result.finalAnalysis).toBeDefined();
        } finally {
            lifecycleSpy.mockRestore();
            warn.mockRestore();
        }
    });

    it('keeps historical baselines when the run budget has lessons left', async () => {
        const captured: string[] = [];
        const { manager, critic } = createMocks();
        const runBudget = createRunMemoryBudget({ lessonLimit: 2 });
        runBudget.usedLessons = 1;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const lifecycleSpy = spyHistoricalBaselines(captured);

        try {
            const result = await runDeepAnalysisVerification({
                task: 'Verify slate',
                rawInput: SLATE,
                effectiveDynamicPrompt: 'Compile',
                effectiveCompiledReports: 'Reports',
                effectiveHistoricalContext: 'Retrieved 1 lessons: KEEP_THIS_VERIFICATION_LESSON',
                managerAgent: manager,
                analysts: [],
                dedicatedCriticAgent: critic,
                context: new SwarmContext(),
                runBudget,
                memoryCaller: 'deep_verification'
            });

            expect(captured.length).toBeGreaterThan(0);
            expect(captured.every((text) => text.includes('KEEP_THIS_VERIFICATION_LESSON'))).toBe(true);
            expect(result.reason).toBeUndefined();
            expect(warn).not.toHaveBeenCalled();
        } finally {
            lifecycleSpy.mockRestore();
            warn.mockRestore();
        }
    });
});
