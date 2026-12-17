import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { MemoryCortex } from '../memory.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { AnalysisLifecycle } from '../lifecycle.ts';
import { executeSwarmWorkflow } from './index.ts';
import { compileSynthesisPrompt } from './synthesisPipeline.ts';
import {
    clearSeatFeedbackCache,
    getSeatFeedbackNote,
    recordSeatFeedback,
    recordSeatFeedbackOnChange,
    SEAT_FEEDBACK_NOTE_MAX_CHARS,
    SEAT_FEEDBACK_NOTE_MAX_LINES
} from './seatFeedback.ts';
import { createSeatMemoryBudget } from './memoryGrounding.ts';
import { runScorecardSeat } from './scorecard.ts';

function makeCortex() {
    const lessons = new Map<string, any>();
    const upsertGradedLesson = vi.fn(async (id: string, payload: Record<string, any>) => {
        lessons.set(id, payload);
        return id;
    });
    const retrieve = vi.fn(async (_query: string, opts?: any) => {
        return [...lessons.values()].filter(record =>
            record.category === 'seat_feedback' &&
            (!opts?.agentRole || record.agentRole === opts.agentRole)
        );
    });
    return { lessons, upsertGradedLesson, retrieve };
}

const VALID_SCORECARD = {
    seat: 'a1',
    picks: [{ row: 'R12', note: 'steam toward the home side' }],
    edge: 3.4,
    key_risk: 'Starter is a late scratch risk',
    confidence: 0.61,
    status: 'ok'
};

describe('AG6 seat feedback lessons and notes', () => {
    beforeEach(() => {
        clearSeatFeedbackCache();
    });

    it('records one structured lesson once, logs seat/game/reason, and scopes the note to that seat', async () => {
        const cortex = makeCortex();
        const context = new SwarmContext();
        (context as any).id = 'wf-1';
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const input = {
                cortex: cortex as any,
                context,
                appId: 'app',
                workflowId: 'wf-1',
                seat: 'a1',
                role: 'Quant Analyst',
                gameId: 'nba-1',
                domain: 'sports-betting',
                kind: 'repair' as const,
                source: 'test_guard',
                reason: 'missing pass field in critic verdict',
                fix: 'guard inserted pass boolean',
                produced: 'malformed reply'
            };
            const first = await recordSeatFeedback(input);
            const second = await recordSeatFeedback(input);

            expect(first).toBeTruthy();
            expect(second).toBe(first);
            expect(cortex.upsertGradedLesson).toHaveBeenCalledTimes(1);
            const payload = cortex.upsertGradedLesson.mock.calls[0]![1]!;
            expect(payload.category).toBe('seat_feedback');
            expect(payload.seatFeedback).toBe(true);
            expect(payload.agentRole).toBe('a1');
            expect(payload.gameId).toBe('nba-1');
            expect(payload.produced).toBe('malformed reply');
            expect(payload.wrong).toContain('missing pass field');
            expect(payload.fix).toContain('inserted pass');
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('seat=a1 game=nba-1 reason=missing pass field'));

            clearSeatFeedbackCache();
            const note = await getSeatFeedbackNote({ cortex: cortex as any, appId: 'app', seat: 'a1' });
            expect(cortex.retrieve).toHaveBeenCalledWith(
                expect.stringContaining('a1'),
                expect.objectContaining({ appId: 'app', agentRole: 'a1', includeShared: false }),
                expect.any(Number)
            );
            expect(note).toContain('SEAT FEEDBACK FOR A1');
            expect(note).toContain('nba-1');
            expect(note.split('\n').length).toBeLessThanOrEqual(SEAT_FEEDBACK_NOTE_MAX_LINES);
            expect(note.length).toBeLessThanOrEqual(SEAT_FEEDBACK_NOTE_MAX_CHARS);

            const otherSeat = await getSeatFeedbackNote({ cortex: cortex as any, appId: 'app', seat: 'a2' });
            expect(otherSeat).toBe('');
        } finally {
            warn.mockRestore();
        }
    });

    it('strips stale R# row ids from seat feedback writes and reads', async () => {
        const cortex = makeCortex();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await recordSeatFeedback({
                cortex: cortex as any,
                appId: 'app',
                workflowId: 'wf-stale-row',
                seat: 'a1',
                gameId: 'nba-1',
                kind: 'repair',
                source: 'row_guard',
                reason: 'pick R53 did not match the game row R75',
                fix: 'drop R53 and keep the matched pick',
                produced: '{"picks":[{"row":"R53"}]}'
            });
            const payload = cortex.upsertGradedLesson.mock.calls[0]![1]!;
            expect(payload.reason).toContain('did not match the game row');
            expect(payload.reason).toContain('prior-slate row');
            expect(payload.fix).toContain('keep the matched pick');
            expect(payload.produced).toContain('"picks"');
            expect(JSON.stringify(payload)).not.toMatch(/\bR\d+\b/);

            clearSeatFeedbackCache();
            const note = await getSeatFeedbackNote({ cortex: cortex as any, appId: 'app', seat: 'a1' });
            expect(note).toContain('did not match the game row');
            expect(note).toContain('keep the matched pick');
            expect(note).not.toMatch(/\bR\d+\b/);

            const legacy = makeCortex();
            legacy.lessons.set('legacy-seat', {
                category: 'seat_feedback',
                seatFeedback: true,
                agentRole: 'a2',
                gameId: 'nba-2',
                feedbackKind: 'repair',
                reason: 'old reason R53',
                fix: 'old fix R75'
            });
            clearSeatFeedbackCache();
            const legacyNote = await getSeatFeedbackNote({ cortex: legacy as any, appId: 'app', seat: 'a2' });
            expect(legacyNote).toContain('old reason');
            expect(legacyNote).toContain('old fix');
            expect(legacyNote).not.toMatch(/\bR\d+\b/);
        } finally {
            warn.mockRestore();
        }
    });

    it('caps the note and returns nothing when the existing seat budget is spent', async () => {
        const cortex = makeCortex();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            for (let i = 0; i < 4; i++) {
                await recordSeatFeedback({
                    cortex: cortex as any,
                    appId: 'app',
                    workflowId: 'wf-budget',
                    seat: 'manager',
                    gameId: `nba-${i + 1}`,
                    kind: 'rewrite',
                    source: `source_${i}`,
                    reason: `wrong field ${i}`,
                    fix: `fix ${i}`,
                    produced: `reply ${i}`
                });
            }
            const note = await getSeatFeedbackNote({ cortex: cortex as any, appId: 'app', seat: 'manager' });
            expect(note.split('\n').length).toBeLessThanOrEqual(SEAT_FEEDBACK_NOTE_MAX_LINES);
            expect(note.length).toBeLessThanOrEqual(SEAT_FEEDBACK_NOTE_MAX_CHARS);
            const spent = createSeatMemoryBudget('manager', { lessonLimit: 0 });
            expect(await getSeatFeedbackNote({
                cortex: cortex as any,
                appId: 'app',
                seat: 'manager',
                memoryBudget: spent
            })).toBe('');
        } finally {
            warn.mockRestore();
        }
    });

    it('records a rewrite only when a deterministic sanitizer actually changed output', async () => {
        const cortex = makeCortex();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const base = {
                cortex: cortex as any,
                appId: 'app',
                workflowId: 'wf-rewrite',
                seat: 'a1',
                gameId: 'nba-1',
                kind: 'rewrite' as const,
                source: 'test_sanitizer',
                reason: 'pick row did not match slate row',
                fix: 'dropped mismatched pick'
            };
            await recordSeatFeedbackOnChange(base, 'same', 'same');
            expect(cortex.upsertGradedLesson).not.toHaveBeenCalled();
            await recordSeatFeedbackOnChange(base, 'before', 'after');
            await recordSeatFeedbackOnChange(base, 'before', 'after');
            expect(cortex.upsertGradedLesson).toHaveBeenCalledTimes(1);
            expect(cortex.upsertGradedLesson.mock.calls[0]![1]!.feedbackKind).toBe('rewrite');
        } finally {
            warn.mockRestore();
        }
    });

    it('records a scorecard repair once and a scorecard rejection once after retry', async () => {
        const cortex = makeCortex();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const replies = [{ bad: 'first' }, VALID_SCORECARD];
            let index = 0;
            const agent: any = {
                id: 'a1',
                role: 'Quant Analyst',
                provider: 'fake-mock',
                modelName: 'fake-model',
                run: vi.fn(async () => replies[Math.min(index++, replies.length - 1)])
            };
            const context = new SwarmContext();
            (context as any).id = 'wf-score-repair';
            const repaired = await runScorecardSeat({
                agent,
                seat: 'a1',
                prompt: 'Analyze',
                context,
                runConfig: {},
                gameId: 'nba-1',
                memoryCortex: cortex as any,
                appId: 'app',
                workflowId: 'wf-score-repair'
            });
            expect(repaired.repaired).toBe(true);
            const repairLessons = [...cortex.lessons.values()].filter(r => r.category === 'seat_feedback');
            expect(repairLessons).toHaveLength(1);
            expect(repairLessons[0].feedbackKind).toBe('repair');
            expect(repairLessons[0].agentRole).toBe('a1');
            expect(repairLessons[0].gameId).toBe('nba-1');

            clearSeatFeedbackCache();
            const rejectCortex = makeCortex();
            let rejectCalls = 0;
            const badAgent: any = {
                id: 'a2',
                role: 'Market Analyst',
                provider: 'fake-mock',
                modelName: 'fake-model',
                run: vi.fn(async () => 'not a scorecard json')
            };
            const rejectContext = new SwarmContext();
            (rejectContext as any).id = 'wf-score-reject';
            const rejected = await runScorecardSeat({
                agent: badAgent,
                seat: 'a2',
                prompt: 'Analyze',
                context: rejectContext,
                runConfig: {},
                gameId: 'nba-2',
                memoryCortex: rejectCortex as any,
                appId: 'app',
                workflowId: 'wf-score-reject'
            });
            expect(rejected.repaired).toBe(false);
            await runScorecardSeat({
                agent: badAgent,
                seat: 'a2',
                prompt: 'Analyze',
                context: rejectContext,
                runConfig: {},
                gameId: 'nba-2',
                memoryCortex: rejectCortex as any,
                appId: 'app',
                workflowId: 'wf-score-reject'
            });
            rejectCalls = rejectCortex.upsertGradedLesson.mock.calls.length;
            const rejectLessons = [...rejectCortex.lessons.values()].filter(r => r.category === 'seat_feedback');
            expect(rejectLessons).toHaveLength(1);
            expect(rejectLessons[0].feedbackKind).toBe('reject');
            expect(rejectCalls).toBe(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('records a fast-path analyst rejection once and shows the note to that seat on the next run', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let instructions: string[] = [];
        let reply = 'Plain text fast reply without JSON syntax.';
        ProviderRegistry.register({
            providerName: 'seat-feedback-fast-prov',
            async call(options: any) {
                instructions.push(String(options.systemInstruction || ''));
                return reply;
            }
        });
        try {
            const cortex = new MemoryCortex({ defaultAppId: 'seat-feedback-fast-app' });
            const upsertSpy = vi.spyOn(cortex, 'upsertGradedLesson');
            const agents = [
                { id: 'manager', role: 'Manager Node', provider: 'seat-feedback-fast-prov', apiKey: 'k', model: 'm' },
                { id: 'analyst', role: 'Fast Analyst', provider: 'seat-feedback-fast-prov', apiKey: 'k', model: 'm' }
            ];
            await executeSwarmWorkflow({
                task: 'ping healthcheck seat feedback',
                data: '',
                forceFullSwarm: false,
                memoryCortex: cortex,
                disableMemoryRetrieval: true,
                settings: { appId: 'seat-feedback-fast-app', agents }
            });
            const feedbackWrites = upsertSpy.mock.calls.filter(([, payload]) => payload?.category === 'seat_feedback');
            expect(feedbackWrites).toHaveLength(1);
            expect(feedbackWrites[0]![1]!.agentRole).toBe('analyst');
            expect(feedbackWrites[0]![1]!.feedbackKind).toBe('reject');

            reply = JSON.stringify({ insights: ['Clean reply'], anomalies: [], summary: 'Clean reply' });
            instructions = [];
            await executeSwarmWorkflow({
                task: 'ping healthcheck seat feedback second',
                data: '',
                forceFullSwarm: false,
                memoryCortex: cortex,
                disableMemoryRetrieval: true,
                settings: { appId: 'seat-feedback-fast-app', agents }
            });
            expect(instructions.join('\n')).toContain('SEAT FEEDBACK FOR ANALYST');
        } finally {
            warn.mockRestore();
        }
    });

    it('injects a manager feedback note into the manager instruction for the next run', () => {
        const manager = new Agent('Executive Manager', 'mock-model', 'mock-provider' as any, 'k');
        const note = '=== SEAT FEEDBACK FOR MANAGER ===\n- [nba-1] repair: bad field -> fixed';
        compileSynthesisPrompt({
            task: 'Evaluate NBA slate',
            rawInput: 'event_id=nba-1 | sport=nba | Team A @ Team B | options: R1 Team A -3.5 (-110)',
            analysts: [],
            managerAgent: manager,
            allAnalystReports: [],
            clusterDigests: {},
            historicalContext: '',
            context: new SwarmContext(),
            params: { task: 'Evaluate NBA slate' } as any,
            settings: { responseSchema: 'betting_card' } as any,
            bypassCache: false,
            managerFeedbackNote: note
        });
        expect(manager.getSystemInstruction()).toContain(note);
    });

    it('records a gate rejection lesson once for the manager seat', async () => {
        const cortex = makeCortex();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const proposer: any = {
                id: 'manager',
                role: 'Manager Node',
                modelName: 'sim-m',
                provider: 'simulated',
                run: vi.fn(async () => JSON.stringify({ foo: 'bar' }))
            };
            const critic: any = {
                role: 'Risk Critic',
                modelName: 'sim-c',
                provider: 'simulated',
                run: vi.fn(async () => JSON.stringify({ pass: true, feedback: 'ok' }))
            };
            const context = new SwarmContext();
            (context as any).id = 'wf-life';
            const slate = 'event_id=nba-1 | sport=basketball_nba | Team A @ Team B | options: R1 away Team A -3.5 (-110)';
            const lifecycle = new AnalysisLifecycle(proposer, critic, 1, {
                memoryCortex: cortex as any,
                appId: 'app',
                workflowId: 'wf-life',
                domain: 'sports-betting'
            });
            const first = await lifecycle.executeAndVerify({ fullBoard: slate }, context, 'Evaluate NBA slate', 'Audit');
            const second = await lifecycle.executeAndVerify({ fullBoard: slate }, context, 'Evaluate NBA slate', 'Audit');
            expect(first.success).toBe(false);
            expect(second.success).toBe(false);
            expect(cortex.upsertGradedLesson).toHaveBeenCalledTimes(1);
            const payload = cortex.upsertGradedLesson.mock.calls[0]![1]!;
            expect(payload.category).toBe('seat_feedback');
            expect(payload.feedbackKind).toBe('reject');
            expect(payload.agentRole).toBe('manager');
            expect(payload.gameId).toBe('nba-1');
            expect(payload.wrong).toContain('Schema violation');
        } finally {
            warn.mockRestore();
        }
    });
});
