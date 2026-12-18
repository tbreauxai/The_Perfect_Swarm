import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QdrantStorageAdapter, MIN_DENSE_SIMILARITY_SCORE } from './qdrantStorage.ts';
import type { StoredMemoryPoint } from '../types.ts';

describe('QdrantStorageAdapter', () => {
    let mockClient: any;
    let adapter: QdrantStorageAdapter;

    beforeEach(() => {
        mockClient = {
            getCollections: vi.fn().mockResolvedValue({ collections: [{ name: 'test_cortex' }] }),
            getCollection: vi.fn().mockResolvedValue({ payload_schema: {} }),
            createCollection: vi.fn().mockResolvedValue(true),
            createPayloadIndex: vi.fn().mockResolvedValue(true),
            query: vi.fn().mockResolvedValue({ points: [] }),
            upsert: vi.fn().mockResolvedValue({ status: 'completed' }),
            setPayload: vi.fn().mockResolvedValue({ status: 'completed' }),
            retrieve: vi.fn().mockResolvedValue([]),
            delete: vi.fn().mockResolvedValue({ status: 'completed' }),
            deleteCollection: vi.fn().mockResolvedValue(true),
            scroll: vi.fn().mockResolvedValue({ points: [] })
        };

        adapter = new QdrantStorageAdapter({
            collectionName: 'test_cortex',
            client: mockClient
        });
    });

    const createMockPoint = (id: string, content: string = 'Test'): StoredMemoryPoint => ({
        id,
        denseVector: [0.1, 0.2, 0.3],
        sparseVector: { indices: [1], values: [0.9] },
        payload: {
            content,
            appId: 'test-app',
            originApp: 'test-app',
            domain: 'general',
            frequency: 1,
            qualityRating: 0.8,
            verified: true,
            timestamp: new Date().toISOString(),
            lastSeen: new Date().toISOString()
        }
    });

    it('reports available when valid client is provided', () => {
        expect(adapter.isAvailable).toBe(true);
    });

    it('initializes collection and creates payload indexes', async () => {
        const initialized = await adapter.initialize('test-app');
        expect(initialized).toBe(true);
        expect(mockClient.getCollections).toHaveBeenCalled();
        expect(mockClient.createPayloadIndex).toHaveBeenCalled();
    });

    it('skips redundant payload index creation when indexes already exist in schema', async () => {
        mockClient.getCollection.mockResolvedValueOnce({
            payload_schema: {
                originApp: { data_type: 'keyword' },
                domain: { data_type: 'keyword' },
                memoryType: { data_type: 'keyword' },
                entityIds: { data_type: 'keyword' },
                workflowId: { data_type: 'keyword' },
                appId: { data_type: 'keyword' },
                app_id: { data_type: 'keyword' },
                visibility: { data_type: 'keyword' },
                targetApps: { data_type: 'keyword' },
                agentRole: { data_type: 'keyword' },
                qualityRating: { data_type: 'float' },
                verified: { data_type: 'bool' },
                rule_type: { data_type: 'keyword' },
                sport: { data_type: 'keyword' },
                sportKey: { data_type: 'keyword' },
                sport_key: { data_type: 'keyword' },
                eventId: { data_type: 'keyword' },
                eventIds: { data_type: 'keyword' },
                market_type: { data_type: 'keyword' },
                clv: { data_type: 'float' },
                market: { data_type: 'keyword' },
                vetoFlag: { data_type: 'bool' },
                lessonId: { data_type: 'keyword' },
                embedModel: { data_type: 'keyword' }
                // Notice outcome, gradedAt, and feedbackProcessed are missing!
            }
        });

        const customAdapter = new QdrantStorageAdapter({
            collectionName: 'test_cortex_schema',
            client: mockClient
        });
        mockClient.getCollections.mockResolvedValueOnce({ collections: [{ name: 'test_cortex_schema' }] });

        await customAdapter.initialize('test-app');

        // Should only create missing indexes: outcome, gradedAt, feedbackProcessed
        expect(mockClient.createPayloadIndex).toHaveBeenCalledTimes(3);
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('test_cortex_schema', {
            field_name: 'outcome',
            field_schema: 'keyword'
        });
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('test_cortex_schema', {
            field_name: 'gradedAt',
            field_schema: 'keyword'
        });
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('test_cortex_schema', {
            field_name: 'feedbackProcessed',
            field_schema: 'bool'
        });
    });

    it('stores new points via upsert', async () => {
        const pt = createMockPoint('pt-1', 'Sample knowledge');
        const storedId = await adapter.store(pt, true);

        expect(storedId).toBe('pt-1');
        expect(mockClient.upsert).toHaveBeenCalledWith('test_cortex', {
            wait: false,
            points: [
                {
                    id: 'pt-1',
                    vector: {
                        dense: pt.denseVector,
                        sparse: pt.sparseVector
                    },
                    payload: pt.payload
                }
            ]
        });
    });

    it('merges similar points when deduplication threshold is met', async () => {
        mockClient.query.mockResolvedValueOnce({
            points: [
                {
                    id: 'existing-pt',
                    score: 0.95,
                    payload: {
                        content: 'Existing knowledge',
                        frequency: 2,
                        qualityRating: 0.7
                    }
                }
            ]
        });

        const pt = createMockPoint('pt-2', 'Similar knowledge');
        const storedId = await adapter.store(pt, true);

        expect(storedId).toBe('existing-pt');
        expect(mockClient.setPayload).toHaveBeenCalled();
    });

    it('storeBatch defaults to fast bulk upsert without deduplication', async () => {
        const pts = [createMockPoint('batch-1'), createMockPoint('batch-2')];
        const ids = await adapter.storeBatch(pts);

        expect(ids).toEqual(['batch-1', 'batch-2']);
        expect(mockClient.upsert).toHaveBeenCalledWith('test_cortex', {
            wait: false,
            points: expect.arrayContaining([
                expect.objectContaining({ id: 'batch-1' }),
                expect.objectContaining({ id: 'batch-2' })
            ])
        });
        expect(mockClient.query).not.toHaveBeenCalled(); // No deduplication query
    });

    it('storeBatch executes per-point deduplication when requested', async () => {
        const pts = [createMockPoint('batch-dup-1'), createMockPoint('batch-dup-2')];
        const ids = await adapter.storeBatch(pts, { deduplicate: true });

        expect(ids).toEqual(['batch-dup-1', 'batch-dup-2']);
        // Query called for duplicate check on each point
        expect(mockClient.query).toHaveBeenCalledTimes(2);
    });

    it('searches points with configurable RRF and prefetch parameters', async () => {
        mockClient.query.mockResolvedValueOnce({
            points: [
                {
                    id: 'pt-hit-1',
                    score: 0.91,
                    payload: { content: 'Hit 1' }
                }
            ]
        });

        const results = await adapter.search(
            [0.1, 0.2, 0.3],
            { appId: 'test-app', limit: 5, rrfK: 45, prefetchFactor: 2, hnswEf: 128 },
            { indices: [1], values: [0.8] }
        );

        expect(results.length).toBe(1);
        expect(mockClient.query).toHaveBeenCalledWith('test_cortex', expect.objectContaining({
            query: { rrf: { k: 45 } },
            prefetch: expect.arrayContaining([
                expect.objectContaining({
                    using: 'dense',
                    limit: 40, // (max(5, 5) * 4) * 2 = 20 * 2 = 40
                    params: { hnsw_ef: 128 }
                })
            ])
        }));
    });

    it('paginates through multiple scroll pages with next_page_offset and DuelOdds filter', async () => {
        mockClient.scroll
            .mockResolvedValueOnce({
                points: [
                    { id: 'p1', vector: [0.1], payload: { appId: 'duelodds', content: 'c1' } },
                    { id: 'p2', vector: [0.2], payload: { originApp: 'duelodds', content: 'c2' } }
                ],
                next_page_offset: 'offset-page-2'
            })
            .mockResolvedValueOnce({
                points: [
                    { id: 'p3', vector: [0.3], payload: { appId: 'duelodds', content: 'c3' } }
                ],
                next_page_offset: null
            });

        const points = await adapter.scroll({ appId: 'duelodds' });

        expect(points.length).toBe(3);
        expect(mockClient.scroll).toHaveBeenCalledTimes(2);

        // Verify DuelOdds safeguard: filter includes appId, app_id, and originApp disjunction
        expect(mockClient.scroll).toHaveBeenCalledWith('test_cortex', expect.objectContaining({
            filter: {
                must: [
                    {
                        should: [
                            { key: 'appId', match: { value: 'duelodds' } },
                            { key: 'app_id', match: { value: 'duelodds' } },
                            { key: 'originApp', match: { value: 'duelodds' } }
                        ]
                    }
                ]
            }
        }));
    });

    it('respects maxPoints safety cap during scroll pagination', async () => {
        mockClient.scroll.mockResolvedValue({
            points: [
                { id: 'p1', vector: [0.1], payload: {} },
                { id: 'p2', vector: [0.2], payload: {} },
                { id: 'p3', vector: [0.3], payload: {} }
            ],
            next_page_offset: 'some-offset'
        });

        const points = await adapter.scroll({ maxPoints: 2 });
        expect(points.length).toBe(2);
    });

    it('supports custom HNSW and quantization profiles on collection creation', async () => {
        mockClient.getCollections.mockResolvedValueOnce({ collections: [] });

        const customAdapter = new QdrantStorageAdapter({
            collectionName: 'custom_hnsw_col',
            client: mockClient,
            hnswConfig: { m: 32, ef_construct: 256 },
            quantizationConfig: { scalar: { type: 'int8', quantile: 0.95 } }
        });

        await customAdapter.initialize('test-app');

        expect(mockClient.createCollection).toHaveBeenCalledWith('custom_hnsw_col', expect.objectContaining({
            hnsw_config: expect.objectContaining({ m: 32, ef_construct: 256 }),
            quantization_config: { scalar: { type: 'int8', quantile: 0.95 } }
        }));
    });

    it('deletes and wipes points', async () => {
        const deleted = await adapter.delete(['pt-1', 'pt-2']);
        expect(deleted).toBe(true);
        expect(mockClient.delete).toHaveBeenCalledWith('test_cortex', {
            wait: true,
            points: ['pt-1', 'pt-2']
        });

        const wiped = await adapter.wipe('test-app');
        expect(wiped).toBe(true);
        expect(mockClient.delete).toHaveBeenCalled();
    });

    it('enforces trusted appId, public visibility, sport, entityIds, and asOf cutoff on Qdrant search hits', async () => {
        mockClient.query.mockResolvedValueOnce({
            points: [
                {
                    id: 'valid-public-lesson',
                    score: 0.96,
                    payload: {
                        content: 'Public pre-cutoff NFL lesson for KC',
                        appId: 'duelodds',
                        originApp: 'duelodds',
                        visibility: 'public',
                        sport: 'americanfootball_nfl',
                        entityIds: ['KC'],
                        available_at: '2026-11-05T12:00:00.000Z',
                        graded_at: '2026-11-05T12:00:00.000Z'
                    }
                },
                {
                    id: 'post-cutoff-lesson',
                    score: 0.99,
                    payload: {
                        content: 'Leaked post-cutoff lesson',
                        appId: 'duelodds',
                        originApp: 'duelodds',
                        visibility: 'public',
                        sport: 'americanfootball_nfl',
                        entityIds: ['KC'],
                        available_at: '2026-11-06T19:00:00.000Z',
                        graded_at: '2026-11-06T19:00:00.000Z'
                    }
                },
                {
                    id: 'private-user-lesson',
                    score: 0.98,
                    payload: {
                        content: 'Private user memory',
                        appId: 'duelodds',
                        originApp: 'duelodds',
                        visibility: 'private',
                        userId: 'user-123',
                        sport: 'americanfootball_nfl',
                        entityIds: ['KC'],
                        available_at: '2026-11-05T12:00:00.000Z'
                    }
                },
                {
                    id: 'cross-sport-lesson',
                    score: 0.97,
                    payload: {
                        content: 'NBA lesson',
                        appId: 'duelodds',
                        originApp: 'duelodds',
                        visibility: 'public',
                        sport: 'basketball_nba',
                        entityIds: ['KC'],
                        available_at: '2026-11-05T12:00:00.000Z'
                    }
                },
                {
                    id: 'cross-entity-lesson',
                    score: 0.95,
                    payload: {
                        content: 'Other NFL team lesson',
                        appId: 'duelodds',
                        originApp: 'duelodds',
                        visibility: 'public',
                        sport: 'americanfootball_nfl',
                        entityIds: ['DAL'],
                        available_at: '2026-11-05T12:00:00.000Z'
                    }
                }
            ]
        });

        const hits = await adapter.search([0.1, 0.2, 0.3], {
            appId: 'duelodds',
            includeShared: false,
            publicOnly: true,
            sport: 'americanfootball_nfl',
            entityIds: ['KC', 'BUF'],
            asOf: '2026-11-06T18:00:00.000Z',
            limit: 5
        });

        expect(hits).toHaveLength(1);
        expect(hits[0]?.id).toBe('valid-public-lesson');
    });

    it('L72 drops dense hits below the similarity floor, keeps strong hits, and logs counts', async () => {
        mockClient.query.mockResolvedValueOnce({
            points: [
                {
                    id: 'weak-hit',
                    score: 0.12,
                    payload: { content: 'Weak unrelated lesson', appId: 'test-app', originApp: 'test-app', domain: 'general' }
                },
                {
                    id: 'strong-hit',
                    score: 0.88,
                    payload: { content: 'Strong relevant lesson', appId: 'test-app', originApp: 'test-app', domain: 'general' }
                }
            ]
        });
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const results = await adapter.search([1, 0, 0], { appId: 'test-app', limit: 5 });

            expect(results.map((r) => r.id)).toEqual(['strong-hit']);
            expect(results[0]?.vectorScore).toBe(0.88);
            expect(results[0]?.retrievalMode).toBe('dense');
            expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('retrieved=2'));
            expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('dropped=1'));
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('L72 parses empty search results cleanly', async () => {
        mockClient.query.mockResolvedValueOnce({ points: [] });
        await expect(adapter.search([1, 0, 0], { appId: 'test-app' })).resolves.toEqual([]);

        mockClient.query.mockResolvedValueOnce({});
        await expect(adapter.search([1, 0, 0], { appId: 'test-app' })).resolves.toEqual([]);
    });

    it('L72 reads the dense similarity floor from environment configuration', async () => {
        const oldFloor = process.env.CORTEX_MIN_SIMILARITY_SCORE;
        process.env.CORTEX_MIN_SIMILARITY_SCORE = '0.95';
        mockClient.query.mockResolvedValueOnce({
            points: [
                { id: 'below', score: 0.90, payload: { content: 'Below floor' } },
                { id: 'above', score: 0.96, payload: { content: 'Above floor' } }
            ]
        });
        try {
            const results = await adapter.search([1, 0, 0], { appId: 'test-app' });
            expect(results.map((r) => r.id)).toEqual(['above']);
            expect(mockClient.query).toHaveBeenCalledWith(
                'test_cortex',
                expect.objectContaining({ score_threshold: 0.95 })
            );
        } finally {
            if (oldFloor === undefined) delete process.env.CORTEX_MIN_SIMILARITY_SCORE;
            else process.env.CORTEX_MIN_SIMILARITY_SCORE = oldFloor;
        }
    });

    it('L72 applies the dense floor to hybrid prefetch while keeping sparse lexical hits', async () => {
        mockClient.query.mockResolvedValueOnce({
            points: [
                {
                    id: 'weak-dense',
                    score: 0.016,
                    vector: { dense: [0, 1, 0], sparse: { indices: [9], values: [1] } },
                    payload: { content: 'Weak dense and no sparse overlap', appId: 'test-app', originApp: 'test-app', domain: 'general' }
                },
                {
                    id: 'strong-dense',
                    score: 0.016,
                    vector: { dense: [1, 0, 0] },
                    payload: { content: 'Strong dense lesson', appId: 'test-app', originApp: 'test-app', domain: 'general' }
                },
                {
                    id: 'sparse-hit',
                    score: 0.016,
                    vector: { dense: [0, 1, 0], sparse: { indices: [7], values: [2] } },
                    payload: { content: 'Sparse lexical lesson', appId: 'test-app', originApp: 'test-app', domain: 'general' }
                }
            ]
        });
        const results = await adapter.search(
            [1, 0, 0],
            { appId: 'test-app', limit: 5 },
            { indices: [7], values: [1] }
        );

        expect(results.map((r) => r.id)).toEqual(['strong-dense', 'sparse-hit']);
        expect(results.every((r) => r.retrievalMode === 'hybrid')).toBe(true);
        expect(mockClient.query).toHaveBeenCalledWith(
            'test_cortex',
            expect.objectContaining({
                prefetch: expect.arrayContaining([
                    expect.objectContaining({
                        using: 'dense',
                        score_threshold: MIN_DENSE_SIMILARITY_SCORE
                    })
                ]),
                with_vector: true
            })
        );
    });
});
