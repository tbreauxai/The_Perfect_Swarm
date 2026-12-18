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

describe('L62 verification recovery respects critic allowlist', () => {
    const SLATE = [
        'event_id=nba-401910121 | sport=basketball_nba | Cleveland Cavaliers @ Orlando Magic | rows=R11:ML CLE(+130)',
        'event_id=nba-401910120 | sport=basketball_nba | Golden State Warriors @ Indiana Pacers | rows=R24:TOT O 225.5(-110)'
    ].join('\n');
    const specialistPicks = [
        { row: 'R11', side: 'ML CLE(+130)', eventId: 'nba-401910121', market: 'moneyline', reason: 'R11 row supports CLE moneyline.' },
        { row: 'R24', side: 'TOT O 225.5(-110)', eventId: 'nba-401910120', market: 'total', reason: 'R24 row supports over 225.5.' }
    ];
    function createMocks() {
        const manager: any = {
            role: 'Manager',
            provider: 'groq',
            modelName: 'mock-m',
            setSystemInstruction: vi.fn(),
            run: vi.fn(async () => JSON.stringify({ summary: 'Verified test.', picks: [], components: [] }))
        };
        const critic: any = {
            role: 'Verification Critic',
            provider: 'openrouter',
            modelName: 'mock-c',
            setSystemInstruction: vi.fn(),
            getFallbacks: () => [],
            run: vi.fn(async () => JSON.stringify({ pass: true, feedback: 'ok' }))
        };
        return { manager, critic };
    }
    async function recoverWithLifecycleFailure(overrides: Record<string, any> = {}) {
        const { manager, critic } = createMocks();
        const spy = vi.spyOn(AnalysisLifecycle.prototype, 'executeAndVerify').mockRejectedValue(
            new Error('manager verification failed')
        );
        try {
            return await runDeepAnalysisVerification({
                task: 'Verify slate',
                rawInput: SLATE,
                effectiveDynamicPrompt: 'Compile',
                effectiveCompiledReports: 'Reports',
                effectiveHistoricalContext: '',
                managerAgent: manager,
                analysts: [],
                dedicatedCriticAgent: critic,
                context: new SwarmContext(),
                specialistPicks,
                criticVerdictApproved: true,
                approvedRowIds: ['R11'],
                ...overrides
            } as any);
        } finally {
            spy.mockRestore();
        }
    }

    it('restores only the critic-approved proposed leg when the manager lifecycle fails (critic R11, specialists R11+R24)', async () => {
        const result = await recoverWithLifecycleFailure();
        expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(['R11']);
        expect(result.finalAnalysis.criticApproved).toBe(true);
        expect(result.finalAnalysis.wageringPass).toBe(false);
    });

    it('restores both proposed legs when the critic approved R11 and R24', async () => {
        const result = await recoverWithLifecycleFailure({ approvedRowIds: ['R11', 'R24'] });
        expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
        expect(result.finalAnalysis.criticApproved).toBe(true);
    });

    it('keeps critic unavailable, blanket veto, and explicit veto fail-closed in verification recovery', async () => {
        await expect(recoverWithLifecycleFailure({ criticAuditFailed: true })).rejects.toThrow('manager verification failed');
        await expect(recoverWithLifecycleFailure({ criticBlanketVeto: true })).rejects.toThrow('manager verification failed');
        await expect(recoverWithLifecycleFailure({ criticVerdictApproved: false })).rejects.toThrow('manager verification failed');
    });
});
