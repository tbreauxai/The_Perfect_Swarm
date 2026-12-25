import { describe, it, expect, vi } from 'vitest';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { Agent } from '../agent.ts';
import { formatLearnedVerdictContent, runLearningPipeline } from './learningPipeline.ts';
import { resolveMemoryGrounding } from './memoryGrounding.ts';
import { compileSynthesisPrompt } from './synthesisPipeline.ts';
import { createAnalystExecutor } from './analystExecution.ts';

const LONG_LESSON = [
    'Condition: when a confirmed starter scratch lands after the market already moved the favorite in an NFL spread matchup such as KC at BUF, do not chase the first steam move; wait for the closing line to settle and confirm the replacement rotation.',
    'Reason: the first move is usually a liquidity gap, not a real repricing of the matchup, so the closing spread can still offer value on the home side.',
    'Follow-up: re-check the injury report 30 minutes before kickoff, compare the backup defender against the opponent primary option, and drop the KC spread leg if the replacement ranks in the bottom five of the rotation for minutes and defensive rating.',
    'For NFL spread bets, log the opening line, the steam move, the confirmed scratch, and the closing line so the next KC or BUF matchup is graded with the same context.',
    'When the NFL spread market moves on injury news and the model still sees value on the original number, confirm the backup rotation and the opposing pass rush before keeping the pick.',
    'If the replacement defender allows a high target rate, downgrade the KC spread edge and re-check the BUF passing attack before kickoff.',
    'After the game, record whether the closing line moved back toward the opening number and whether the backup rotation held up for the full four quarters.',
    'LESSON_TAIL_SENTINEL'
].join(' ');

const GAME_DATA = 'event_id=nfl-1 | sport=nfl | KC @ BUF | options: R1 KC -3.5 (-110)';

function createLocalCortex(): MemoryCortex {
    const embeddingProvider = {
        dimension: 768,
        async embed(text: string): Promise<number[]> {
            return DeterministicLocalEmbeddingProvider.computeVector(text, 768);
        }
    };
    return new MemoryCortex({
        defaultAppId: 'test-app',
        isolatedStore: true,
        autoSave: false,
        embeddingProvider
    });
}

describe('lesson whole text', () => {
    it('keeps a lesson longer than 1200 chars through store, retrieve, manager prompt, and analyst prompt', async () => {
        expect(LONG_LESSON.length).toBeGreaterThan(1200);
        const pipelineCortex = createLocalCortex();

        // 1. Store through the learning pipeline; metadata lesson/feedback and content keep the full text.
        const learned: any[] = [];
        const ctx = new SwarmContext();
        (ctx as any).id = 'wf-lesson-whole';
        await runLearningPipeline({
            task: 'NFL spread value on KC at BUF',
            data: GAME_DATA,
            finalAnalysis: {
                ui_title: 'NFL spread analysis',
                summary: 'KC covers the spread after the line settled.',
                picks: [{ row: 'R1', market: 'spread' }],
                wageringPass: false,
                criticApproved: true
            },
            context: ctx,
            params: {
                task: 'NFL spread value on KC at BUF',
                userPrompt: 'NFL spread value on KC at BUF',
                domain: 'nfl',
                onMemoryLearned: (m: any) => learned.push(m)
            } as any,
            settings: { appId: 'test-app', domain: 'nfl', feedbackSettings: { enabled: false } } as any,
            workflowStartTime: Date.now() - 100,
            complexity: 'complex',
            workflowLifecycleResult: {
                success: true,
                computedRating: 0.92,
                criticFeedback: LONG_LESSON
            },
            analysts: [{ id: 'a1', role: 'Quant Proposer', provider: 'gemini', modelName: 'gemini-3.5-flash-lite' } as any],
            managerAgent: { id: 'mgr', role: 'Manager', provider: 'gemini', modelName: 'gemini-3.5-flash-lite' } as any,
            memoryCortex: pipelineCortex,
            targetAppId: 'test-app',
            cacheKey: 'k-lesson-whole',
            cacheQuery: 'q-lesson-whole',
            agentConfigVersion: 'v1',
            tieredCacheEnabled: false,
            profilingEnabled: false,
            coordinationEnabled: false,
            workflowTotalTokens: 100,
            workflowPromptTokensSaved: 0,
            workflowOriginalPromptTokens: 100,
            workflowCompressedPromptTokens: 100,
            workflowDeduplicatedCount: 0
        });

        expect(learned).toHaveLength(1);
        expect(learned[0].metadata.lesson).toBe(LONG_LESSON);
        expect(learned[0].metadata.feedback).toBe(LONG_LESSON);
        expect(learned[0].content).toContain(LONG_LESSON);
        expect(formatLearnedVerdictContent('NFL spread value on KC at BUF', { ui_title: 'NFL spread analysis' }, LONG_LESSON))
            .toContain(LONG_LESSON);

        // 2. Store a graded lesson through MemoryCortex.store (sanitizeMemoryWrite) and confirm the stored payload is whole.
        const cortex = createLocalCortex();
        const lessonContent = `Prompt: NFL spread value on KC at BUF\nResult: KC covers\nLesson: ${LONG_LESSON}`;
        const storedId = await cortex.store(lessonContent, {
            appId: 'test-app',
            originApp: 'test-app',
            domain: 'nfl',
            memoryType: 'graded_lesson',
            lesson: LONG_LESSON,
            feedback: LONG_LESSON,
            qualityRating: 0.92,
            verified: true
        });
        expect(storedId).toBeTruthy();
        const storedPoint = cortex.fallbackStore.find((point: any) => point.id === storedId);
        const storedPayload = storedPoint?.payload as Record<string, any>;
        expect(storedPayload.lesson).toBe(LONG_LESSON);
        expect(storedPayload.feedback).toBe(LONG_LESSON);
        expect(storedPayload.content).toContain(LONG_LESSON);

        // 3. Retrieve through resolveMemoryGrounding; the full lesson survives formatting and block assembly.
        const grounding = await resolveMemoryGrounding({
            memoryCortex: cortex,
            task: 'NFL spread value on KC at BUF',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: true,
            domains: ['nfl'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext()
        });
        expect(grounding.historicalContext).toContain(LONG_LESSON);
        expect(grounding.historicalContext).not.toContain('...LESSON');

        // 4. Manager prompt assembly injects the full lesson.
        const manager = new Agent('Executive Manager', 'gemini-3.5-flash-lite', 'gemini', 'mock-key');
        const compiled = compileSynthesisPrompt({
            task: 'NFL spread value on KC at BUF',
            rawInput: GAME_DATA,
            analysts: [new Agent('Quant Proposer', 'gemini-3.5-flash-lite', 'gemini', 'mock-key')],
            managerAgent: manager,
            allAnalystReports: [[]],
            clusterDigests: {},
            historicalContext: grounding.historicalContext,
            context: new SwarmContext(),
            params: { task: 'NFL spread value on KC at BUF', eventIds: ['nfl-1'] } as any,
            bypassCache: true
        });
        expect(compiled.effectiveDynamicPrompt).toContain(LONG_LESSON);
        expect(compiled.effectiveDynamicPrompt).not.toContain('[trimmed for manager context ceiling]');

        // 5. Analyst prompt assembly injects the full lesson without the 450-char cap.
        let capturedPrompt = '';
        const analyst: any = {
            id: 'a1',
            role: 'Quant Proposer',
            provider: 'gemini',
            modelName: 'gemini-3.5-flash-lite',
            setSystemInstruction: vi.fn(),
            getSystemInstruction: vi.fn(() => ''),
            run: vi.fn(async (prompt: string) => {
                capturedPrompt = prompt;
                return JSON.stringify({ summary: 'ok', analysis: 'ok', picks: [], insights: [], anomalies: [] });
            })
        };
        const executeAnalyst = createAnalystExecutor({
            task: 'NFL spread value on KC at BUF',
            chunks: [GAME_DATA],
            profile: {},
            historicalContext: grounding.historicalContext,
            targetAppId: 'test-app',
            context: new SwarmContext(),
            toolRegistry: new ToolRegistry(),
            analystClusterMap: new Map(),
            bypassCache: true,
            eventIds: ['nfl-1'],
            disableMemoryRetrieval: true
        });
        await executeAnalyst(analyst, GAME_DATA, 0);
        expect(capturedPrompt).toContain('Lessons:');
        expect(capturedPrompt).toContain(LONG_LESSON);
    });

    it('trims a long analyst lesson block to fit the 5,600 Groq cap and still runs the analyst', async () => {
        const longLessons = 'Retrieved 30 relevant historical baselines from memory:\n' +
            Array.from({ length: 30 }, (_, i) => `[Baseline ${i + 1}]: Lesson ${i + 1} ${'detail '.repeat(80)}`).join('\n');
        let capturedPrompt = '';
        let capturedSystem = '';
        const analyst: any = {
            id: 'a1',
            role: 'Quant Proposer',
            provider: 'groq',
            modelName: 'openai/gpt-oss-120b',
            setSystemInstruction: vi.fn((system: string) => { capturedSystem = system; }),
            getSystemInstruction: vi.fn(() => capturedSystem),
            run: vi.fn(async (prompt: string) => {
                capturedPrompt = prompt;
                return JSON.stringify({ summary: 'ok', analysis: 'ok', picks: [], insights: [], anomalies: [] });
            })
        };
        const executeAnalyst = createAnalystExecutor({
            task: 'NFL spread value on KC at BUF',
            chunks: [GAME_DATA],
            profile: {},
            historicalContext: longLessons,
            targetAppId: 'test-app',
            context: new SwarmContext(),
            toolRegistry: new ToolRegistry([]),
            analystClusterMap: new Map(),
            bypassCache: true,
            eventIds: ['nfl-1'],
            disableMemoryRetrieval: true
        });
        await executeAnalyst(analyst, GAME_DATA, 0);
        expect(capturedSystem.length + capturedPrompt.length).toBeLessThanOrEqual(5600);
        expect(capturedPrompt).toContain('Lessons:');
        expect(capturedPrompt).toContain('[Baseline 1]:');
        expect(capturedPrompt).not.toContain('[Baseline 30]:');
        expect(capturedPrompt).toContain('R1');
    });
});
