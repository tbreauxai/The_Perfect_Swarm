import { describe, it, expect, vi, afterEach } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { REQUIRE_FULL_PROMPT_TOKEN_LIMITS, checkTargetLimits } from '../agent.ts';
import {
    PRODUCER_COHERE_FALLBACK_MODEL,
    PRODUCER_SEAT_CHAIN,
    SINGLE_SEAT_BACKUP_MODEL,
    SINGLE_SEAT_MAX_OUTPUT_TOKENS,
    SINGLE_SEAT_PRIMARY_MODEL,
    SINGLE_SEAT_ROLE,
    buildSingleSeatPrompt,
    executeSingleSeatReasoning,
    buildSingleSeatRecordFacts,
    formatSingleSeatFundamentals,
    resolveSingleSeatAgent
} from './singleSeat.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';

const BOARD = [
    '=== COMPACT SLATE ===',
    'event_id=nba-1 | sport=nba | Celtics @ Knicks | commence=2026-12-19T00:00Z | options: R1 Celtics -3.5 (-110), R2 Knicks +3.5 (-110)',
    'event_id=nba-2 | sport=nba | Lakers @ Suns | commence=2026-12-19T02:00Z | options: R3 Lakers +2.5 (-110), R4 Suns -2.5 (-110)'
].join('\n');

const ENTRIES: UnifiedGameDossierEntry[] = [
    {
        eventId: 'nba-1',
        matchup: 'Celtics @ Knicks',
        sport: 'nba',
        rows: 'R1:Celtics -3.5 | R2:Knicks +3.5',
        fundamentals: 'Home (NYK): W-L 5-5 | Net Margin -1.2 | L5: 2-3 | Away (BOS): W-L 8-2 | Net Margin 7.4 | L5: 4-1',
        injuries: 'Summary: New York Knicks (0 OUT, 1 Q) vs Boston Celtics (0 OUT, 0 Q) | Health Balance: away_advantage',
        market: 'STALE: line and consensus older than 6h - do not use for a pick | Open: home Knicks -2.5 -> -3.5 | Steam: TOWARD away Boston Celtics',
        hasDirectionalSteam: true,
        outCountDiff: 1,
        netMarginGap: 8.6
    },
    {
        eventId: 'nba-2',
        matchup: 'Lakers @ Suns',
        sport: 'nba',
        rows: 'R3:Lakers +2.5 | R4:Suns -2.5',
        fundamentals: 'Suns 6-4 L10, +2.1 net margin. Lakers 4-6 L10, -3.0 net margin.',
        injuries: 'Health Balance: even. Summary: no key outs.',
        market: 'Open: -2.5 -> -2.5 | Steam: neutral | Divergence: none',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: -5.1
    }
];

afterEach(() => {
    vi.restoreAllMocks();
});

describe('single-seat shadow profile', () => {
    it('puts the complete board and both-sides/form/injury/market instructions in one prompt', () => {
        const headers = parseGameHeaders(BOARD);
        const built = buildSingleSeatPrompt({
            task: 'Analyze the full slate and pick the strongest sides.',
            headers,
            entries: ENTRIES
        });
        expect(built.coverage).toMatchObject({
            games: 2,
            rows: 4,
            fullBoardIncluded: true
        });
        expect(built.systemInstruction).toContain('BOTH sides');
        expect(built.systemInstruction).toContain('Form and matchup fundamentals');
        expect(built.systemInstruction).toContain('Injuries and roster availability');
        expect(built.systemInstruction).toContain('Line movement and market signal');
        expect(built.systemInstruction).toContain('record both sides\' evidence (form, injuries, line movement)');
        expect(built.systemInstruction).toContain('PROSE ACCURACY — QUOTE EXACTLY');
        expect(built.systemInstruction).toContain('never "8-2 away"');
        expect(built.prompt).toContain('R1');
        expect(built.prompt).toContain('R4');
        expect(built.prompt).toContain('TOWARD away');
        expect(built.prompt).toContain('Home team (NYK) overall W-L 5-5');
        expect(built.prompt).toContain('Away team (BOS) overall W-L 8-2');
        expect(built.prompt).toContain('Record facts (quote exactly): Home team (NYK): overall W-L 5-5');
        expect(built.prompt).toContain('Boston Celtics (0 OUT');
        expect(built.prompt).toContain('STALE');
    });

    it('formats overall records and home/away splits so the seat cannot call overall W-L a road record', () => {
        const raw =
            'Home (UC_IRVINE_ANTEATERS): W-L 7-3 | PF/PA 80.2 / 68.3 | Net Margin 11.9 | Season 7-3 (6-2 Home, Diff +11.9) | L5: 4-1 WWWWL | Away (NEW_MEXICO_LOBOS): W-L 8-2 | PF/PA 86.6 / 74.9 | Net Margin 11.7 | Season 8-2 (0-2 Away, Diff +11.7) | L5: 5-0 WWWWW';
        const formatted = formatSingleSeatFundamentals(raw);
        expect(formatted).toContain('Home team (UC_IRVINE_ANTEATERS) overall W-L 7-3');
        expect(formatted).toContain('Season 7-3 (Home split 6-2, Diff +11.9)');
        expect(formatted).toContain('Away team (NEW_MEXICO_LOBOS) overall W-L 8-2');
        expect(formatted).toContain('Season 8-2 (Away split 0-2, Diff +11.7)');
        expect(formatted).not.toContain('Away (NEW_MEXICO_LOBOS): W-L');
        const facts = buildSingleSeatRecordFacts(raw);
        expect(facts).toBe(
            'Record facts (quote exactly): Home team (UC_IRVINE_ANTEATERS): overall W-L 7-3, home split 6-2. Away team (NEW_MEXICO_LOBOS): overall W-L 8-2, away split 0-2.'
        );
    });

    it('configures producer chain Super -> Gemini -> Groq -> Cohere -> Ultra last', () => {
        expect(SINGLE_SEAT_PRIMARY_MODEL).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
        expect(SINGLE_SEAT_BACKUP_MODEL).toMatch(/ultra-550b/i);
        expect(PRODUCER_COHERE_FALLBACK_MODEL).toBe('command-a-03-2025');
        expect(PRODUCER_SEAT_CHAIN.map((t) => `${t.provider}/${t.model}`)).toEqual([
            'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);
        const resolved = resolveSingleSeatAgent({
            nvidiaApiKey: 'test-nvidia-key',
            geminiApiKey: 'test-gemini-key',
            groqApiKey: 'test-groq-key',
            cohereApiKey: 'test-cohere-key'
        });
        expect(resolved.agent.provider).toBe('nvidia');
        expect(resolved.agent.modelName).toBe(SINGLE_SEAT_PRIMARY_MODEL);
        expect(resolved.agent.preserveFallbackOrder).toBe(true);
        expect(resolved.chain.map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);
        expect(resolved.agent.getFallbacks().map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);
    });

    it('sends the single-seat Super primary thinking-off and keeps the 6144 output cap', async () => {
        const { NvidiaAdapter } = await import('../providers/nvidia.ts');
        const adapter = new NvidiaAdapter();
        const bodies: any[] = [];
        const prevFetch = globalThis.fetch;
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            bodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: '{"picks":[]}' }, finish_reason: 'stop' }]
                })
            } as any;
        });
        try {
            await adapter.call({
                apiKey: 'nvapi-test-key',
                modelName: SINGLE_SEAT_PRIMARY_MODEL,
                prompt: 'Analyze the board',
                role: SINGLE_SEAT_ROLE,
                agentId: 'single-seat',
                config: { responseMimeType: 'application/json', maxTokens: SINGLE_SEAT_MAX_OUTPUT_TOKENS },
                timeoutMs: 75000
            });
            expect(bodies).toHaveLength(1);
            expect(bodies[0].chat_template_kwargs).toEqual({ enable_thinking: false });
            expect(bodies[0].reasoning_effort).toBeUndefined();
            expect(bodies[0].max_tokens).toBe(SINGLE_SEAT_MAX_OUTPUT_TOKENS);
        } finally {
            globalThis.fetch = prevFetch;
        }
    });

    it('fails over from Super to Gemini 3.8 Flash on timeout and logs the serving provider', async () => {
        const calls: Array<{ provider: string; model: string }> = [];
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => ({
            providerName: provider,
            call: vi.fn(async (options: any) => {
                calls.push({ provider, model: options.modelName });
                expect(options.config?.maxTokens).toBe(SINGLE_SEAT_MAX_OUTPUT_TOKENS);
                if (options.modelName === SINGLE_SEAT_PRIMARY_MODEL) {
                    throw new Error('[TIMEOUT] NVIDIA request timed out after 75000ms.');
                }
                return JSON.stringify({
                    ui_title: 'Single-Seat Shadow Pick',
                    summary: 'Celtics are the strongest side on the board.',
                    analysis: 'Celtics have better form and favorable steam; other games pass.',
                    picks: [
                        {
                            row: 'R1',
                            eventId: 'nba-1',
                            side: 'Celtics -3.5',
                            pick: 'Celtics -3.5',
                            market: 'spread',
                            confidence: 0.71,
                            reason: 'Better L10 form and market steam toward the Celtics.',
                            reasons: ['Celtics +7.4 net margin L10', 'Line moved from -2.5 to -3.5'],
                            reasonSource: 'Fundamentals'
                        }
                    ],
                    wageringPass: false,
                    pass: false,
                    criticApproved: true,
                    status: 'ok'
                });
            })
        }) as any);

        const resolved = resolveSingleSeatAgent({
            nvidiaApiKey: 'test-nvidia-key',
            geminiApiKey: 'test-gemini-key',
            groqApiKey: 'test-groq-key'
        });
        const context = new SwarmContext();
        const result = await executeSingleSeatReasoning({
            agent: resolved.agent,
            task: 'Analyze the full slate and pick the strongest sides.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: ENTRIES,
            context,
            bypassCache: true
        });

        expect(calls).toEqual([
            { provider: 'nvidia', model: SINGLE_SEAT_PRIMARY_MODEL },
            { provider: 'gemini', model: 'gemini-3.8-flash' }
        ]);
        expect(result.fallbackUsed).toBe(true);
        expect(result.actualProvider).toBe('gemini');
        expect(result.servedModel).toBe('gemini-3.8-flash');
        expect(result.actualModel).toContain('gemini-3.8-flash');
        expect(result.providerChain).toEqual([
            'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);
        expect(result.finalAnalysis.picks).toHaveLength(1);
        expect(result.finalAnalysis.picks[0]).toMatchObject({
            row: 'R1',
            reason: 'Better L10 form and market steam toward the Celtics.',
            reasonSource: 'Fundamentals'
        });
        expect(result.finalAnalysis.singleSeat.enabled).toBe(true);
        expect(result.finalAnalysis.singleSeat.actualProvider).toBe('gemini');
        expect(result.finalAnalysis.singleSeat.servedModel).toBe('gemini-3.8-flash');
        expect(context.events.some((e) => e.agentRole === SINGLE_SEAT_ROLE && e.action === 'Single-Seat Board Coverage')).toBe(true);
        expect(context.events.some((e) => e.agentRole === SINGLE_SEAT_ROLE && /^Completed execution/i.test(String(e.action || '')) && /gemini/.test(String(e.modelName || '')))).toBe(true);
    });

    it('on Super 429 quota skips Ultra (same dead Nvidia provider) and serves from Gemini', async () => {
        const calls: Array<{ provider: string; model: string }> = [];
        const nvidiaBodies: any[] = [];
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => ({
            providerName: provider,
            call: vi.fn(async (options: any) => {
                calls.push({ provider, model: options.modelName });
                if (provider === 'nvidia') {
                    nvidiaBodies.push(options.modelName);
                    throw new Error('[RATE_LIMIT_429] NVIDIA quota exceeded: free-models-per-day limit reached');
                }
                return JSON.stringify({
                    ui_title: 'Single-Seat Shadow Pick',
                    summary: 'Celtics are the strongest side on the board.',
                    analysis: 'Celtics have better form and favorable steam; other games pass.',
                    picks: [
                        {
                            row: 'R1',
                            eventId: 'nba-1',
                            side: 'Celtics -3.5',
                            pick: 'Celtics -3.5',
                            market: 'spread',
                            confidence: 0.71,
                            reason: 'Better L10 form and market steam toward the Celtics.',
                            reasons: ['Celtics +7.4 net margin L10'],
                            reasonSource: 'Fundamentals'
                        }
                    ],
                    wageringPass: false,
                    pass: false,
                    criticApproved: true,
                    status: 'ok'
                });
            })
        }) as any);

        const resolved = resolveSingleSeatAgent({
            nvidiaApiKey: 'test-nvidia-key',
            geminiApiKey: 'test-gemini-key',
            groqApiKey: 'test-groq-key'
        });
        const context = new SwarmContext();
        const result = await executeSingleSeatReasoning({
            agent: resolved.agent,
            task: 'Analyze the full slate and pick the strongest sides.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: ENTRIES,
            context,
            bypassCache: true
        });

        expect(calls).toEqual([
            { provider: 'nvidia', model: SINGLE_SEAT_PRIMARY_MODEL },
            { provider: 'gemini', model: 'gemini-3.8-flash' }
        ]);
        expect(nvidiaBodies).toEqual([SINGLE_SEAT_PRIMARY_MODEL]);
        expect(nvidiaBodies).not.toContain(SINGLE_SEAT_BACKUP_MODEL);
        expect(result.actualProvider).toBe('gemini');
        expect(result.fallbackUsed).toBe(true);
        expect(result.finalAnalysis.singleSeat.failovers.some((f: any) => f.failover?.fromProvider === 'nvidia')).toBe(true);
        expect(result.finalAnalysis.singleSeat.failovers.some((f: any) => f.failover?.fromProvider === 'nvidia' && f.failover?.toProvider === 'gemini')).toBe(true);
    });

    it('completes via Cohere when Super returns 502 and Gemini times out', async () => {
        const calls: Array<{ provider: string; model: string }> = [];
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => ({
            providerName: provider,
            call: vi.fn(async (options: any) => {
                calls.push({ provider, model: options.modelName });
                if (provider === 'nvidia') throw new Error('[SERVER_ERROR_502] NVIDIA: Bad Gateway');
                if (provider === 'gemini') throw new Error('[TIMEOUT] Gemini request timed out after 75000ms.');
                if (provider === 'cohere') {
                    return JSON.stringify({
                        ui_title: 'Single-Seat Shadow Pick',
                        summary: 'Celtics are the strongest side on the board.',
                        analysis: 'Celtics have better form and favorable steam; other games pass.',
                        picks: [
                            {
                                row: 'R1',
                                eventId: 'nba-1',
                                side: 'Celtics -3.5',
                                pick: 'Celtics -3.5',
                                market: 'spread',
                                confidence: 0.71,
                                reason: 'Better L10 form and market steam toward the Celtics.',
                                reasons: ['Celtics +7.4 net margin L10', 'Line moved from -2.5 to -3.5'],
                                reasonSource: 'Fundamentals'
                            }
                        ],
                        wageringPass: false,
                        pass: false,
                        criticApproved: true,
                        status: 'ok'
                    });
                }
                throw new Error(`unexpected provider ${provider}`);
            })
        }) as any);

        const resolved = resolveSingleSeatAgent({
            nvidiaApiKey: 'test-nvidia-key',
            geminiApiKey: 'test-gemini-key',
            cohereApiKey: 'test-cohere-key'
        });
        const context = new SwarmContext();
        const result = await executeSingleSeatReasoning({
            agent: resolved.agent,
            task: 'Analyze the full slate and pick the strongest sides.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: ENTRIES,
            context,
            bypassCache: true
        });

        expect(calls).toEqual([
            { provider: 'nvidia', model: SINGLE_SEAT_PRIMARY_MODEL },
            { provider: 'gemini', model: 'gemini-3.8-flash' },
            { provider: 'cohere', model: PRODUCER_COHERE_FALLBACK_MODEL }
        ]);
        expect(calls.some((c) => /ultra/i.test(c.model))).toBe(false);
        expect(result.actualProvider).toBe('cohere');
        expect(result.servedModel).toBe(PRODUCER_COHERE_FALLBACK_MODEL);
        expect(result.fallbackUsed).toBe(true);
        expect(result.finalAnalysis.picks).toHaveLength(1);
        expect(result.finalAnalysis.picks[0].row).toBe('R1');
        expect(result.finalAnalysis.singleSeat.actualProvider).toBe('cohere');
        expect(result.finalAnalysis.singleSeat.servedModel).toBe(PRODUCER_COHERE_FALLBACK_MODEL);
        expect(context.events.some((e) => e.agentRole === SINGLE_SEAT_ROLE && /^Completed execution/i.test(String(e.action || '')) && /cohere/.test(String(e.modelName || '')))).toBe(true);
    });

    it('skips oversized Cohere instead of trimming when requireFullPrompt exceeds its window', () => {
        const limit = REQUIRE_FULL_PROMPT_TOKEN_LIMITS.cohere || 128_000;
        // Whitespace-separated chunks estimate above the token window without a single huge token.
        const hugePrompt = Array.from({ length: 1000 }, () => 'x'.repeat(600)).join(' ');
        const target = {
            provider: 'cohere' as const,
            modelName: PRODUCER_COHERE_FALLBACK_MODEL,
            apiKey: 'test-cohere-key'
        };
        const skipped = checkTargetLimits(
            target,
            PRODUCER_COHERE_FALLBACK_MODEL,
            hugePrompt,
            undefined,
            5000,
            undefined,
            'cohere',
            false,
            true
        );
        expect(skipped.ok).toBe(false);
        expect(skipped.reason).toBe('prompt_exceeds_provider_limit');
        expect(skipped.estimatedTokens).toBeGreaterThan(limit);

        const fits = checkTargetLimits(
            target,
            PRODUCER_COHERE_FALLBACK_MODEL,
            'small full board prompt',
            undefined,
            5000,
            undefined,
            'cohere',
            false,
            true
        );
        expect(fits.ok).toBe(true);
        expect(fits.estimatedTokens).toBeLessThan(limit);
    });
});
