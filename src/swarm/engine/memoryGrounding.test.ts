import { describe, it, expect, vi } from 'vitest';
import { buildEnrichedCortexQuery, resolveMemoryGrounding } from './memoryGrounding.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';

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
