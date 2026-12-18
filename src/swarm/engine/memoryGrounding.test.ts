import { describe, it, expect, vi } from 'vitest';
import {
    buildEnrichedCortexQuery,
    createRunMemoryBudget,
    createSeatMemoryBudget,
    guardCallerMemoryBudget,
    resolveMemoryGrounding,
    type SeatMemoryBudget
} from './memoryGrounding.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';

const GENERIC_PARLAY = "What's the best 3 leg parlay to place today?";

function createStubCortex(records: any[] = []) {
    return {
        lookupActionPlan: vi.fn(async () => ({ hit: false })),
        retrieve: vi.fn<(query: string, opts?: any, limit?: number) => Promise<any[]>>(
            async () => records
        ),
        retrieveExemplars: vi.fn<(query: string, opts?: any) => Promise<string>>(
            async () => ''
        ),
        retrieveContrastivePostMortems: vi.fn<
            (query: string, opts?: any) => Promise<{ wins: any[]; losses: any[]; formattedBlock: string }>
        >(async () => ({
            wins: [],
            losses: [],
            formattedBlock: ''
        })),
        resetTelemetryState: vi.fn()
    };
}

describe('HybridCortex query enrichment', () => {
    it('adds domains, parlay and market words to a generic prompt', () => {
        const query = buildEnrichedCortexQuery(GENERIC_PARLAY, {
            domains: ['ncaaf', 'nhl'],
            allowParlay: true
        });
        expect(query.startsWith(GENERIC_PARLAY)).toBe(true);
        for (const token of ['ncaaf', 'nhl', 'parlay', 'spread', 'moneyline', 'total']) {
            expect(query).toContain(token);
        }
    });

    it('leaves a prompt that already names its sport and market unchanged', () => {
        const task = 'NFL spread value on KC at BUF';
        expect(buildEnrichedCortexQuery(task, { domains: ['nfl'] })).toBe(task);
    });

    it('adds only the missing market words', () => {
        const task = 'NBA player props for tonight';
        expect(buildEnrichedCortexQuery(task, { domains: ['nba'] })).toBe(
            `${task} spread moneyline total`
        );
    });

    it('treats several domains as a parlay and never emits the multi token', () => {
        const query = buildEnrichedCortexQuery('Picks for today', { domains: ['nba', 'nhl'] });
        expect(query).toContain('parlay');
        expect(query).not.toContain('multi');
    });

    it('derives sport tokens from compact slate data', () => {
        const query = buildEnrichedCortexQuery('Picks for today', {
            data: 'event_id=ncaaf-1 | sport=ncaaf | Duke @ Army'
        });
        expect(query).toContain('ncaaf');
    });

    it('escapes regex characters in a domain token', () => {
        const query = buildEnrichedCortexQuery('Best picks today', { domains: ['c++'] });
        expect(query).toContain('c++');
        expect(query).toContain('spread');
    });

    it('does not repeat a token already present in the prompt', () => {
        const query = buildEnrichedCortexQuery('NCAAF parlay picks', {
            domains: ['ncaaf'],
            allowParlay: true
        });
        expect(query).toBe('NCAAF parlay picks spread moneyline total');
    });
});

describe('HybridCortex retrieval wiring', () => {
    it('L54 bundle matches the legacy three-call outputs with one embed and per-view searches', async () => {
        const query = 'NFL spread value on KC at BUF';
        const records = Array.from({ length: 30 }, (_, index) => {
            const lowQuality = index < 15;
            const similarity = lowQuality
                ? 0.99 - index * 0.005
                : 0.82 - (index - 15) * 0.004;
            const content = lowQuality
                ? `Near low-quality NFL lesson ${index}.`
                : `Farther high-quality NFL lesson ${index}.`;
            return {
                content,
                vector: [similarity, Math.sqrt(1 - similarity * similarity)],
                lesson: {
                    lessonId: `l54-${index}`,
                    domain: 'nfl',
                    sport: 'nfl',
                    outcome: 'won',
                    clv: (index % 3) + 0.5,
                    qualityRating: lowQuality ? 0.1 + index * 0.01 : 0.9 + (index - 15) * 0.005,
                    content
                }
            };
        });
        const makeCortex = () => {
            const vectors = new Map<string, number[]>();
            for (const record of records) vectors.set(record.content, record.vector);
            vectors.set(query, [1, 0]);
            let embedCalls = 0;
            const cortex = new MemoryCortex({
                isolatedStore: true,
                defaultAppId: 'test-app',
                embeddingProvider: {
                    dimension: 2,
                    async embed(text: string): Promise<number[]> {
                        embedCalls++;
                        return vectors.get(text) ?? [1, 0];
                    }
                },
                semanticCacheConfig: { similarityThreshold: 2 }
            });
            return {
                cortex,
                getEmbedCalls: () => embedCalls,
                resetEmbedCalls: () => {
                    embedCalls = 0;
                }
            };
        };
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        try {
            const oldCortex = makeCortex();
            await oldCortex.cortex.ingestLessons(records.map((record) => record.lesson), 'test-app');
            const newCortex = makeCortex();
            await newCortex.cortex.ingestLessons(records.map((record) => record.lesson), 'test-app');
            newCortex.resetEmbedCalls();

            const options = { appId: 'test-app', domain: 'nfl', sport: 'nfl', includeShared: false };
            const oldSearchSpy = vi.spyOn((oldCortex.cortex as any).inMemoryStorage, 'search');
            const newSearchSpy = vi.spyOn((newCortex.cortex as any).inMemoryStorage, 'search');
            try {
                const [oldBaselines, oldExemplars, oldContrastive] = await Promise.all([
                    oldCortex.cortex.retrieve(query, options, 3),
                    oldCortex.cortex.retrieveExemplars(query, {
                        ...options,
                        limit: 2,
                        minRating: 0.7
                    }),
                    oldCortex.cortex.retrieveContrastivePostMortems(query, {
                        ...options,
                        limit: 3
                    })
                ]);
                expect(oldSearchSpy).toHaveBeenCalledTimes(3);
                expect(oldBaselines.map((item: any) => item.lessonId)).toEqual([
                    'l54-14',
                    'l54-13',
                    'l54-12'
                ]);

                const bundle = await newCortex.cortex.retrieveGroundingBundle(query, options, {
                    lessonLimit: 3,
                    exemplarLimit: 2,
                    exemplarMinRating: 0.7,
                    contrastiveLimit: 3
                });

                expect(bundle.baselines).toEqual(oldBaselines);
                expect(bundle.baselines.map((item: any) => item.lessonId)).toEqual([
                    'l54-14',
                    'l54-13',
                    'l54-12'
                ]);
                expect(bundle.exemplars).toEqual(oldExemplars);
                expect(bundle.contrastive).toEqual(oldContrastive);
                expect(newCortex.getEmbedCalls()).toBe(1);
                expect(newSearchSpy).toHaveBeenCalledTimes(3);
                const newSearchCalls = newSearchSpy.mock.calls as Array<[number[], any, any?]>;
                const searchByLimit = new Map(
                    newSearchCalls.map(([, searchOptions]) => [searchOptions.limit, searchOptions])
                );
                expect(Array.from(searchByLimit.keys()).sort((a, b) => Number(a) - Number(b))).toEqual([3, 8, 12]);
                expect(searchByLimit.get(8)?.minRating).toBe(0.7);
                expect(searchByLimit.get(3)?.minRating).toBeUndefined();
                expect(searchByLimit.get(12)?.minRating).toBeUndefined();
                const firstQueryDense = newSearchCalls[0]?.[0];
                for (const [queryDense] of newSearchCalls) {
                    expect(queryDense).toEqual(firstQueryDense);
                }
            } finally {
                oldSearchSpy.mockRestore();
                newSearchSpy.mockRestore();
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('L54 matches legacy outputs when fake storage result order depends on the requested limit', async () => {
        const query = 'NFL spread value on KC at BUF';
        const records = Array.from({ length: 18 }, (_, index) => {
            const won = index % 2 === 0;
            return {
                id: `fake-${index}`,
                payload: {
                    lessonId: `fake-${index}`,
                    content: `Fake ${won ? 'win' : 'loss'} NFL lesson ${index}.`,
                    originApp: 'test-app',
                    appId: 'test-app',
                    domain: 'nfl',
                    sport: 'nfl',
                    memoryType: 'graded_lesson',
                    outcome: won ? 'won' : 'loss',
                    clv: won ? 1 + index * 0.1 : -(1 + index * 0.1),
                    qualityRating: 0.8,
                    timestamp: '2026-01-01T00:00:00.000Z',
                    verified: true,
                    feedbackProcessed: false
                },
                vectorScore: 0.9
            };
        });
        const shiftForLimit = (limit: number | undefined): number => {
            if (limit === 3) return 0;
            if (limit === 8) return 5;
            return 11;
        };
        const makeCortex = () => {
            let embedCalls = 0;
            const search = vi.fn(async (_queryDense: number[], options: any) => {
                const filtered = records.filter((record) =>
                    options.minRating === undefined || record.payload.qualityRating >= options.minRating
                );
                const shift = shiftForLimit(options.limit);
                return filtered
                    .map((_, index) => {
                        const record = filtered[(index + shift) % filtered.length]!;
                        return { id: record.id, payload: { ...record.payload }, vectorScore: record.vectorScore };
                    })
                    .slice(0, Math.max(options.limit || 3, 5) * 4);
            });
            const cortex = new MemoryCortex({
                isolatedStore: true,
                defaultAppId: 'test-app',
                embeddingProvider: {
                    dimension: 2,
                    async embed(): Promise<number[]> {
                        embedCalls++;
                        return [1, 0];
                    }
                },
                semanticCacheConfig: { similarityThreshold: 2 }
            });
            (cortex as any).qdrantStorage = {
                isAvailable: true,
                initialize: vi.fn(async () => true),
                search,
                getLastError: () => null
            };
            return {
                cortex,
                search,
                getEmbedCalls: () => embedCalls,
                resetEmbedCalls: () => {
                    embedCalls = 0;
                }
            };
        };
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        try {
            const options = { appId: 'test-app', domain: 'nfl', sport: 'nfl', includeShared: false };
            const oldCortex = makeCortex();
            const [oldBaselines, oldExemplars, oldContrastive] = await Promise.all([
                oldCortex.cortex.retrieve(query, options, 3),
                oldCortex.cortex.retrieveExemplars(query, {
                    ...options,
                    limit: 2,
                    minRating: 0.7
                }),
                oldCortex.cortex.retrieveContrastivePostMortems(query, {
                    ...options,
                    limit: 3
                })
            ]);
            expect(oldBaselines.map((item: any) => item.lessonId)).toEqual([
                'fake-0',
                'fake-1',
                'fake-2'
            ]);
            expect(oldExemplars).toContain('Fake win NFL lesson 6');
            expect(oldContrastive.wins.length).toBeGreaterThan(0);
            expect(oldContrastive.losses.length).toBeGreaterThan(0);

            const newCortex = makeCortex();
            newCortex.resetEmbedCalls();
            const bundle = await newCortex.cortex.retrieveGroundingBundle(query, options, {
                lessonLimit: 3,
                exemplarLimit: 2,
                exemplarMinRating: 0.7,
                contrastiveLimit: 3
            });

            expect(bundle.baselines).toEqual(oldBaselines);
            expect(bundle.exemplars).toEqual(oldExemplars);
            expect(bundle.contrastive).toEqual(oldContrastive);
            expect(newCortex.getEmbedCalls()).toBe(1);
            expect(newCortex.search).toHaveBeenCalledTimes(3);
            const searchLimits = newCortex.search.mock.calls
                .map(([, searchOptions]: any[]) => searchOptions.limit)
                .sort((a: any, b: any) => Number(a) - Number(b));
            expect(searchLimits).toEqual([3, 8, 12]);
            const firstQueryDense = newCortex.search.mock.calls[0]?.[0];
            for (const [queryDense] of newCortex.search.mock.calls) {
                expect(queryDense).toEqual(firstQueryDense);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('L54 uses one query embedding and legacy per-view searches for a grounding bundle', async () => {
        let embedCalls = 0;
        const provider = {
            dimension: 768,
            async embed(text: string): Promise<number[]> {
                embedCalls++;
                return DeterministicLocalEmbeddingProvider.computeVector(text, 768);
            }
        };
        const cortex = new MemoryCortex({
            isolatedStore: true,
            defaultAppId: 'test-app',
            embeddingProvider: provider
        });
        await cortex.ingestLessons([
            {
                lessonId: 'l54-win',
                domain: 'nfl',
                sport: 'nfl',
                outcome: 'won',
                clv: 2.1,
                qualityRating: 0.9,
                content: 'NFL home dogs cover often.'
            },
            {
                lessonId: 'l54-loss',
                domain: 'nfl',
                sport: 'nfl',
                outcome: 'lost',
                clv: -1.4,
                qualityRating: 0.2,
                content: 'NFL road favorites fade late.'
            }
        ], 'test-app');
        embedCalls = 0;
        const searchSpy = vi.spyOn((cortex as any).inMemoryStorage, 'search');

        try {
            const result = await resolveMemoryGrounding({
                memoryCortex: cortex,
                task: 'NFL spread value on KC at BUF',
                targetAppId: 'test-app',
                includeShared: false,
                bypassCache: false,
                domains: ['nfl'],
                toolRegistry: new ToolRegistry(),
                context: new SwarmContext()
            });

            expect(result.historicalContext).toContain('NFL home dogs cover often');
            expect(result.contrastiveTwinCounts).toEqual({ wins: 1, losses: 1 });
            expect(searchSpy).toHaveBeenCalledTimes(3);
            const searchCalls = searchSpy.mock.calls as Array<[number[], any, any?]>;
            expect(
                searchCalls
                    .map(([, searchOptions]) => searchOptions.limit)
                    .sort((a, b) => Number(a) - Number(b))
            ).toEqual([3, 8, 12]);
            expect(embedCalls).toBe(1);
        } finally {
            searchSpy.mockRestore();
        }
    });

    it('sends the enriched query to cortex retrieval on a generic parlay prompt', async () => {
        const cortex = createStubCortex([
            { id: 'lesson-1', rule: 'NCAAF favorites off a bye cover the spread.' }
        ]);

        const context = new SwarmContext();
        const result = await resolveMemoryGrounding({
            memoryCortex: cortex as any,
            task: GENERIC_PARLAY,
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['ncaaf', 'nhl'],
            allowParlay: true,
            toolRegistry: new ToolRegistry(),
            context
        });

        const query = cortex.retrieve.mock.calls[0]?.[0];
        expect(query).toContain('ncaaf');
        expect(query).toContain('nhl');
        expect(query).toContain('parlay');
        expect(result.historicalContext).toContain('NCAAF favorites off a bye');

        // Every HybridCortex retriever must use the same enriched query.
        expect(cortex.retrieveExemplars.mock.calls[0]?.[0]).toBe(query);
        expect(cortex.retrieveContrastivePostMortems.mock.calls[0]?.[0]).toBe(query);

        // The run-debug surface reports the query that was actually used.
        const retrievalEvent = context.events.find(
            (event) => event.action === 'Cortex Retrieval Complete'
        );
        const summary = (retrievalEvent?.output as any)?.cortexSummary;
        expect(summary?.searchQuery).toBe(query);
        expect(summary?.recordsFound).toBe(1);
    });

    it('returns the graded twin counts the loss-twin gate needs', async () => {
        const cortex = createStubCortex([{ id: 'lesson-3', rule: 'Outdoor unders travel well.' }]);
        cortex.retrieveContrastivePostMortems.mockImplementation(async () => ({
            wins: [{ id: 'win-1' }],
            losses: [{ id: 'loss-1' }, { id: 'loss-2' }],
            formattedBlock: 'GRADED LOSS POST-MORTEMS\n- loss-1\n- loss-2'
        }));

        const result = await resolveMemoryGrounding({
            memoryCortex: cortex as any,
            task: 'NFL total value on A at B',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nfl'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext()
        });

        expect(result.contrastiveTwinCounts).toEqual({ wins: 1, losses: 2 });
    });

    it('sends a specific task to retrieval unchanged', async () => {
        const cortex = createStubCortex([{ id: 'lesson-2', rule: 'NFL home dogs cover often.' }]);

        await resolveMemoryGrounding({
            memoryCortex: cortex as any,
            task: 'NFL spread value on KC at BUF',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nfl'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext()
        });

        expect(cortex.retrieve.mock.calls[0]?.[0]).toBe('NFL spread value on KC at BUF');
    });
});

describe('L31 stale lesson row ids', () => {
    it('strips R# row ids from baselines, exemplars, and contrastive blocks while keeping lesson context', async () => {
        const cortex = createStubCortex([
            {
                id: 'lesson-stale-row',
                rule: 'R53: Fade public road favorites after two overtime games.',
                eventId: 'nba-401',
                selection: 'Celtics -2.5'
            }
        ]);
        cortex.retrieveExemplars.mockImplementation(async () =>
            '[Learning Exemplar 1]: R75: Unders cashed when both defenses ranked top five.'
        );
        cortex.retrieveContrastivePostMortems.mockImplementation(async () => ({
            wins: [{ id: 'win-1' }],
            losses: [{ id: 'loss-1' }],
            formattedBlock:
                '[Contrastive Episodic Memory: Validated Wins vs. Past Pitfalls]\n\n' +
                'GRADED LOSS POST-MORTEMS (AVOID REPEATING THESE BIASES):\n' +
                '  - [Loss/Miss #1]: R53: Chased a stale line after a late injury.'
        }));

        const result = await resolveMemoryGrounding({
            memoryCortex: cortex as any,
            task: 'NBA spread value on Celtics',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nba'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext()
        });

        expect(result.historicalContext).toContain('Fade public road favorites');
        expect(result.historicalContext).toContain('Unders cashed');
        expect(result.historicalContext).toContain('Chased a stale line');
        expect(result.historicalContext).not.toMatch(/\bR\d+\b/);
    });
});

describe('S3a per-seat memory budget', () => {
    it('creates one budget per seat and reuses it for later chunks', async () => {
        const gameData = 'event_id=nba-1 | sport=nba | AWAY @ HOME';
        const budgets: SeatMemoryBudget[] = [];
        const makeAnalyst = (id: string, role: string) => ({
            id,
            role,
            provider: 'groq',
            modelName: 'test-model',
            setSystemInstruction: vi.fn(),
            run: vi.fn(async () =>
                JSON.stringify({ summary: 'ok', analysis: 'ok', picks: [], insights: [], anomalies: [] })
            )
        });
        const executeAnalyst = createAnalystExecutor({
            task: 'Analyze this game',
            chunks: [gameData],
            profile: {},
            historicalContext: '',
            targetAppId: 'test-app',
            context: new SwarmContext(),
            toolRegistry: new ToolRegistry(),
            analystClusterMap: new Map(),
            bypassCache: true,
            eventIds: ['nba-1', 'nba-2'],
            onMemoryBudget: (budget) => budgets.push(budget)
        });

        const a1 = makeAnalyst('a1', 'Quant Specialist');
        const a2 = makeAnalyst('a2', 'Market Specialist');
        await executeAnalyst(a1 as any, gameData, 0);
        await executeAnalyst(a1 as any, gameData, 0);
        await executeAnalyst(a2 as any, gameData, 0);

        expect(budgets).toHaveLength(2);
        expect(budgets.map((b) => b.seat)).toEqual(['a1', 'a2']);
        expect(budgets[0]).not.toBe(budgets[1]);
        expect(budgets[0]).toMatchObject({
            lessonLimit: 6,
            retrievalLimit: 3,
            usedLessons: 0,
            usedRetrievals: 0
        });

        const firstBudget = budgets[0] as SeatMemoryBudget;
        const secondBudget = budgets[1] as SeatMemoryBudget;
        await resolveMemoryGrounding({
            memoryCortex: createStubCortex([
                { id: 'lesson-1', rule: 'NFL home dogs cover often.' }
            ]) as any,
            task: 'NFL spread value on KC at BUF',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nfl'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext(),
            memoryBudget: firstBudget
        });

        expect(firstBudget.usedRetrievals).toBe(3);
        expect(firstBudget.usedLessons).toBe(1);
        expect(secondBudget.usedRetrievals).toBe(0);
        expect(secondBudget.usedLessons).toBe(0);
    });

    it('counts the retrieval calls and lessons kept by memory grounding', async () => {
        const records = [
            { id: 'lesson-1', rule: 'NFL home dogs cover often.' },
            { id: 'lesson-2', rule: 'Outdoor unders travel well.' }
        ];
        const cortex = createStubCortex(records);
        const budget = createSeatMemoryBudget('a1');

        const result = await resolveMemoryGrounding({
            memoryCortex: cortex as any,
            task: 'NFL spread value on KC at BUF',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nfl'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext(),
            memoryBudget: budget
        });

        const callsMade =
            cortex.retrieve.mock.calls.length +
            cortex.retrieveExemplars.mock.calls.length +
            cortex.retrieveContrastivePostMortems.mock.calls.length;
        expect(callsMade).toBe(3);
        expect(budget.usedRetrievals).toBe(callsMade);
        expect(budget.usedLessons).toBe(records.length);
        expect(result.memoryBudget).toBe(budget);
    });

    it('leaves counts unchanged when memory retrieval is disabled', async () => {
        const cortex = createStubCortex([{ id: 'lesson-1', rule: 'Should not be read.' }]);
        const budget = createSeatMemoryBudget('critic');

        const result = await resolveMemoryGrounding({
            memoryCortex: cortex as any,
            task: 'NFL spread value on KC at BUF',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nfl'],
            disableMemoryRetrieval: true,
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext(),
            memoryBudget: budget
        });

        expect(cortex.retrieve).not.toHaveBeenCalled();
        expect(cortex.retrieveExemplars).not.toHaveBeenCalled();
        expect(cortex.retrieveContrastivePostMortems).not.toHaveBeenCalled();
        expect(budget.usedRetrievals).toBe(0);
        expect(budget.usedLessons).toBe(0);
        expect(result.historicalContext).toContain('No prior matching historical baselines');
    });

    it('keeps historical context identical with and without a budget', async () => {
        const records = [{ id: 'lesson-1', rule: 'NFL home dogs cover often.' }];
        const common = {
            task: 'NFL spread value on KC at BUF',
            targetAppId: 'test-app',
            includeShared: false,
            bypassCache: false,
            domains: ['nfl'],
            toolRegistry: new ToolRegistry(),
            context: new SwarmContext()
        };

        const baseline = await resolveMemoryGrounding({
            ...common,
            memoryCortex: createStubCortex(records) as any
        });
        const withBudget = await resolveMemoryGrounding({
            ...common,
            memoryCortex: createStubCortex(records) as any,
            memoryBudget: createSeatMemoryBudget('a1')
        });

        expect(withBudget.historicalContext).toBe(baseline.historicalContext);
        expect(withBudget.reason).toBeUndefined();
    });
});

describe('S3b seat lesson limit', () => {
    const commonParams = {
        task: 'NFL spread value on KC at BUF',
        targetAppId: 'test-app',
        includeShared: false,
        bypassCache: false,
        domains: ['nfl'],
        toolRegistry: new ToolRegistry(),
        context: new SwarmContext()
    };

    it('caps a lesson read to the seat lesson limit', async () => {
        const records = Array.from({ length: 5 }, (_, i) => ({
            id: `lesson-${i + 1}`,
            rule: `Lesson ${i + 1} rule.`
        }));
        const cortex = createStubCortex(records);
        const budget = createSeatMemoryBudget('a1', { lessonLimit: 2 });

        const result = await resolveMemoryGrounding({
            ...commonParams,
            memoryCortex: cortex as any,
            memoryBudget: budget
        });

        expect(cortex.retrieve.mock.calls[0]?.[2]).toBe(2);
        expect(result.historicalContext).toContain('Retrieved 2 relevant historical baselines');
        expect(result.historicalContext).not.toContain('Lesson 3 rule');
        expect(budget.usedLessons).toBe(2);
        expect(result.reason).toBeUndefined();
    });

    it('stops repeated reads for one seat at its lesson limit', async () => {
        const cortex = createStubCortex([{ id: 'lesson-1', rule: 'Only one lesson.' }]);
        const budget = createSeatMemoryBudget('a1', { lessonLimit: 2 });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const first = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                memoryBudget: budget
            });
            const second = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                memoryBudget: budget
            });
            const third = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                memoryBudget: budget
            });

            expect(first.historicalContext).toContain('Only one lesson');
            expect(second.historicalContext).toContain('Only one lesson');
            expect(budget.usedLessons).toBe(2);
            expect(cortex.retrieve.mock.calls.map((call) => call[2])).toEqual([2, 1]);
            expect(third.historicalContext).toBe('');
            expect(third.reason).toBe('lesson_limit_reached');
            expect(cortex.retrieve).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('returns an empty result with a reason and one log line when the seat is spent', async () => {
        const cortex = createStubCortex([{ id: 'lesson-1', rule: 'Should not be read.' }]);
        const budget = createSeatMemoryBudget('a1', { lessonLimit: 2 });
        budget.usedLessons = 2;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const result = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                memoryBudget: budget
            });

            expect(result.historicalContext).toBe('');
            expect(result.actionPlanBypassedQdrant).toBe(false);
            expect(result.reason).toBe('lesson_limit_reached');
            expect(result.memoryBudget).toBe(budget);
            expect(cortex.retrieve).not.toHaveBeenCalled();
            expect(cortex.retrieveExemplars).not.toHaveBeenCalled();
            expect(cortex.retrieveContrastivePostMortems).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0]?.[0])).toContain('lesson_limit_reached');
            expect(String(warn.mock.calls[0]?.[0])).toContain('seat=a1');
        } finally {
            warn.mockRestore();
        }
    });
});

describe('S3c seat allowances and run cap', () => {
    const commonParams = {
        task: 'NFL spread value on KC at BUF',
        targetAppId: 'test-app',
        includeShared: false,
        bypassCache: false,
        domains: ['nfl'],
        toolRegistry: new ToolRegistry(),
        context: new SwarmContext()
    };

    async function createBudgetsThroughExecutor(ids: string[]): Promise<SeatMemoryBudget[]> {
        const gameData = 'event_id=nba-1 | sport=nba | AWAY @ HOME';
        const budgets: SeatMemoryBudget[] = [];
        const executeAnalyst = createAnalystExecutor({
            task: 'Analyze this game',
            chunks: [gameData],
            profile: {},
            historicalContext: '',
            targetAppId: 'test-app',
            context: new SwarmContext(),
            toolRegistry: new ToolRegistry(),
            analystClusterMap: new Map(),
            bypassCache: true,
            eventIds: ['nba-1'],
            onMemoryBudget: (budget) => budgets.push(budget)
        });
        for (const id of ids) {
            const analyst = {
                id,
                role: `${id} Analyst`,
                provider: 'groq',
                modelName: 'test-model',
                setSystemInstruction: vi.fn(),
                run: vi.fn(async () =>
                    JSON.stringify({ summary: 'ok', analysis: 'ok', picks: [], insights: [], anomalies: [] })
                )
            };
            await executeAnalyst(analyst as any, gameData, 0);
        }
        return budgets;
    }

    it('creates a separate allowance per seat sharing one run cap', async () => {
        const budgets = await createBudgetsThroughExecutor(['a1', 'a2']);

        expect(budgets).toHaveLength(2);
        expect(budgets[0]).not.toBe(budgets[1]);
        expect(budgets.map((budget) => budget.seat)).toEqual(['a1', 'a2']);
        expect(budgets[0]?.runBudget).toBeDefined();
        expect(budgets[0]?.runBudget).toBe(budgets[1]?.runBudget);
        expect(budgets[0]?.runBudget).toMatchObject({ lessonLimit: 18, usedLessons: 0 });
    });

    it('does not reduce seat B allowance when seat A spends its own', async () => {
        const budgets = await createBudgetsThroughExecutor(['a1', 'a2']);
        const firstBudget = budgets[0] as SeatMemoryBudget;
        const secondBudget = budgets[1] as SeatMemoryBudget;
        const cortex = createStubCortex([
            { id: 'lesson-1', rule: 'Lesson one.' },
            { id: 'lesson-2', rule: 'Lesson two.' },
            { id: 'lesson-3', rule: 'Lesson three.' }
        ]);

        const first = await resolveMemoryGrounding({
            ...commonParams,
            memoryCortex: cortex as any,
            memoryBudget: firstBudget
        });
        const second = await resolveMemoryGrounding({
            ...commonParams,
            memoryCortex: cortex as any,
            memoryBudget: secondBudget
        });

        expect(first.historicalContext).toContain('Retrieved 3 relevant historical baselines');
        expect(firstBudget.usedLessons).toBe(3);
        expect(second.historicalContext).toContain('Retrieved 3 relevant historical baselines');
        expect(secondBudget.usedLessons).toBe(3);
        expect(firstBudget.runBudget?.usedLessons).toBe(6);
    });

    it('holds one total run cap across many seats that stay under their own limits', async () => {
        const runBudget = createRunMemoryBudget({ lessonLimit: 5 });
        const budgets = ['a1', 'a2', 'a3', 'a4'].map((seat) =>
            createSeatMemoryBudget(seat, { lessonLimit: 3, runBudget })
        );
        const cortex = createStubCortex([
            { id: 'lesson-1', rule: 'Lesson one.' },
            { id: 'lesson-2', rule: 'Lesson two.' }
        ]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const results = [];
            for (const budget of budgets) {
                results.push(
                    await resolveMemoryGrounding({
                        ...commonParams,
                        memoryCortex: cortex as any,
                        memoryBudget: budget
                    })
                );
            }

            expect(runBudget.usedLessons).toBe(5);
            expect(budgets.reduce((sum, budget) => sum + budget.usedLessons, 0)).toBe(5);
            expect(budgets.map((budget) => budget.usedLessons)).toEqual([2, 2, 1, 0]);
            expect(cortex.retrieve.mock.calls.map((call) => call[2])).toEqual([3, 3, 1]);
            expect(results[2]?.historicalContext).toContain('Retrieved 1 relevant historical baselines');
            expect(results[3]?.historicalContext).toBe('');
            expect(results[3]?.reason).toBe('lesson_limit_reached');
            expect(budgets[3]?.usedLessons).toBeLessThan(budgets[3]?.lessonLimit ?? 0);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('holds the run cap when seats read concurrently', async () => {
        const runBudget = createRunMemoryBudget({ lessonLimit: 3 });
        const budgets = ['a1', 'a2', 'a3'].map((seat) =>
            createSeatMemoryBudget(seat, { lessonLimit: 3, runBudget })
        );
        const cortex = createStubCortex([
            { id: 'lesson-1', rule: 'Lesson one.' },
            { id: 'lesson-2', rule: 'Lesson two.' },
            { id: 'lesson-3', rule: 'Lesson three.' }
        ]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const results = await Promise.all(
                budgets.map((budget) =>
                    resolveMemoryGrounding({
                        ...commonParams,
                        memoryCortex: cortex as any,
                        memoryBudget: budget
                    })
                )
            );

            expect(runBudget.usedLessons).toBe(3);
            expect(budgets.reduce((sum, budget) => sum + budget.usedLessons, 0)).toBe(3);
            expect(cortex.retrieve).toHaveBeenCalledTimes(1);
            expect(results.filter((result) => result.historicalContext.includes('Retrieved 3'))).toHaveLength(1);
            expect(results.filter((result) => result.reason === 'lesson_limit_reached')).toHaveLength(2);
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
    });
});

describe('S3d shared run budget for other callers', () => {
    const commonParams = {
        task: 'NFL spread value on KC at BUF',
        targetAppId: 'test-app',
        includeShared: false,
        bypassCache: false,
        domains: ['nfl'],
        toolRegistry: new ToolRegistry(),
        context: new SwarmContext()
    };

    it.each([
        ['manager_critic_synthesis'],
        ['deep_verification'],
        ['betting_reconcile']
    ])('returns the clean no-lessons shape and one log line for a spent run budget at %s', async (caller) => {
        const runBudget = createRunMemoryBudget({ lessonLimit: 2 });
        runBudget.usedLessons = 2;
        const cortex = createStubCortex([{ id: 'lesson-1', rule: 'Should not be read.' }]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const result = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                runBudget,
                memoryCaller: caller
            });

            expect(result.historicalContext).toBe('');
            expect(result.actionPlanBypassedQdrant).toBe(false);
            expect(result.reason).toBe('lesson_limit_reached');
            expect(result.memoryBudget?.seat).toBe(caller);
            expect(result.memoryBudget?.runBudget).toBe(runBudget);
            expect(cortex.retrieve).not.toHaveBeenCalled();
            expect(cortex.retrieveExemplars).not.toHaveBeenCalled();
            expect(cortex.retrieveContrastivePostMortems).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0]?.[0])).toContain('lesson_limit_reached');
            expect(String(warn.mock.calls[0]?.[0])).toContain(`seat=${caller}`);
        } finally {
            warn.mockRestore();
        }
    });

    it('shares one run cap across non-seat caller reads and stops the next caller', async () => {
        const runBudget = createRunMemoryBudget({ lessonLimit: 3 });
        const cortex = createStubCortex([
            { id: 'lesson-1', rule: 'Lesson one.' },
            { id: 'lesson-2', rule: 'Lesson two.' },
            { id: 'lesson-3', rule: 'Lesson three.' }
        ]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const synthesis = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                runBudget,
                memoryCaller: 'manager_critic_synthesis'
            });
            const verification = await resolveMemoryGrounding({
                ...commonParams,
                memoryCortex: cortex as any,
                runBudget,
                memoryCaller: 'deep_verification'
            });

            expect(synthesis.historicalContext).toContain('Retrieved 3 relevant historical baselines');
            expect(synthesis.memoryBudget?.runBudget).toBe(runBudget);
            expect(runBudget.usedLessons).toBe(3);
            expect(verification.historicalContext).toBe('');
            expect(verification.reason).toBe('lesson_limit_reached');
            expect(cortex.retrieve).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('accepts a raw RunMemoryBudget in memoryBudget without throwing', async () => {
        const runBudget = createRunMemoryBudget({ lessonLimit: 1 });
        const cortex = createStubCortex([{ id: 'lesson-1', rule: 'Only one lesson.' }]);

        const result = await resolveMemoryGrounding({
            ...commonParams,
            memoryCortex: cortex as any,
            memoryBudget: runBudget,
            memoryCaller: 'manager_critic_synthesis'
        });

        expect(result.historicalContext).toContain('Retrieved 1 relevant historical baselines');
        expect(result.reason).toBeUndefined();
        expect(result.memoryBudget?.runBudget).toBe(runBudget);
        expect(runBudget.usedLessons).toBe(1);
    });

    it('guardCallerMemoryBudget returns the spent no-lessons result and one log line', () => {
        const runBudget = createRunMemoryBudget({ lessonLimit: 0 });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const guard = guardCallerMemoryBudget({
                runBudget,
                memoryCaller: 'betting_reconcile'
            });

            expect(guard.spentResult?.historicalContext).toBe('');
            expect(guard.spentResult?.actionPlanBypassedQdrant).toBe(false);
            expect(guard.spentResult?.reason).toBe('lesson_limit_reached');
            expect(guard.budget?.seat).toBe('betting_reconcile');
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });
});
